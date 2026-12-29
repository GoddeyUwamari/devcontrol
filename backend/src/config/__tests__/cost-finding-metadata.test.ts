/**
 * C4b-on ON-2: the cost finding metadata allow-list is complete and its C4b-on names are
 * fixed. Every key a detector writes is read from the detectors' own source (the `metadata:`
 * literals of cost-optimization.service.ts, through every helper they spread), so a detector
 * that starts writing a key nobody listed fails here instead of losing the field silently.
 */
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import ts from 'typescript';
import * as contract from '../cost-finding-metadata';

const SERVICES = join(__dirname, '..', '..', 'services');
const DETECTORS = 'cost-optimization.service.ts';

const parse = (file: string) => ts.createSourceFile(file, readFileSync(join(SERVICES, file), 'utf8'), ts.ScriptTarget.Latest, true);
/** Every service module's top-level functions and constants, by name, for resolving what a literal spreads. */
const declarations = new Map<string, ts.FunctionDeclaration | ts.VariableDeclaration>();
// The C4b-on key names are constants of the contract itself (join() resolves the path from SERVICES).
for (const file of [...readdirSync(SERVICES).filter((f) => f.endsWith('.ts')), join('..', 'config', 'cost-finding-metadata.ts')]) {
  for (const statement of parse(file).statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) declarations.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name)) declarations.set(d.name.text, d);
  }
}

const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ? unwrap(node.expression) : node;

/** The keys an expression contributes to the object it is spread into. Throws for a form it can't read, never skips it. */
function keysOf(expression: ts.Expression): string[] {
  const node = unwrap(expression);
  if (ts.isObjectLiteralExpression(node)) return node.properties.flatMap((property) => {
    if (ts.isSpreadAssignment(property)) return keysOf(property.expression);
    const name = property.name!;
    if (!ts.isComputedPropertyName(name)) return [(name as ts.Identifier | ts.StringLiteral).text];
    const constant = declarations.get(name.expression.getText());
    const value = constant && ts.isVariableDeclaration(constant) && constant.initializer ? unwrap(constant.initializer) : undefined;
    if (value && ts.isStringLiteral(value)) return [value.text];
    throw new Error(`Unreadable computed metadata key: ${name.getText()}`);
  });
  if (ts.isConditionalExpression(node)) return [...keysOf(node.whenTrue), ...keysOf(node.whenFalse)];
  if (ts.isIdentifier(node)) {
    const constant = declarations.get(node.text);
    if (constant && ts.isVariableDeclaration(constant) && constant.initializer) return keysOf(constant.initializer);
  }
  if (ts.isCallExpression(node)) {
    const callee = declarations.get(node.expression.getText());
    if (node.expression.getText() === 'Object.freeze') return keysOf(node.arguments[0]);
    if (callee && ts.isFunctionDeclaration(callee) && callee.body) {
      const returned: string[] = [];
      const visit = (child: ts.Node): void => {
        if (ts.isReturnStatement(child) && child.expression) returned.push(...keysOf(child.expression));
        else if (!ts.isFunctionLike(child)) ts.forEachChild(child, visit);
      };
      ts.forEachChild(callee.body, visit);
      return returned;
    }
  }
  throw new Error(`Unreadable metadata expression: ${node.getText().slice(0, 80)}`);
}

function detectorLiterals(): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    // `metadata: issue.metadata` only passes a detector's own object on.
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'metadata' && node.initializer.getText() !== 'issue.metadata') found.push(node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(parse(DETECTORS));
  return found;
}

describe('the metadata allow-list', () => {
  it('lists exactly the keys the detectors write today: none missing (a field would be lost), none stale', () => {
    const literals = detectorLiterals();
    expect(literals.length).toBeGreaterThanOrEqual(16);
    const written = [...new Set(literals.flatMap(keysOf))].sort();
    const c4bOn: readonly string[] = [...contract.SERVER_ONLY_METADATA_KEYS, ...contract.AWS_ENRICHED_METADATA_KEYS, ...contract.C4B_DISPLAY_METADATA_KEYS];
    expect([...contract.DETECTOR_METADATA_KEYS].sort()).toEqual(written.filter((key) => !c4bOn.includes(key)));
    // C4b-on ON-5: the keys its own findings write; the ones on a low-activity finding are added by withAwsSignal (c4b-on-5-evaluation.test.ts).
    expect(written.filter((key) => c4bOn.includes(key))).toEqual(['aws_idle_estimate', 'c4b_server_identity', 'devcontrol_low_activity']);
  });

  it('keeps the keys earlier detector versions wrote, and lists nothing twice', () => {
    expect(contract.RETIRED_DETECTOR_METADATA_KEYS).toEqual([
      'average_cpu', 'cpu_evidence', 'current_instance_class', 'days_analyzed', 'environment', 'estimated_discount', 'recommended_instance_class',
    ]);
    const all = [...contract.DETECTOR_METADATA_KEYS, ...contract.RETIRED_DETECTOR_METADATA_KEYS, ...contract.C4B_DISPLAY_METADATA_KEYS];
    expect(new Set(all).size).toBe(all.length);
    expect([...contract.PUBLIC_METADATA_KEYS].sort()).toEqual([...all].sort());
  });

  it('pins the C4b-on key names (the F-1 restore runbook uses these literals)', () => {
    expect(contract.AWS_ENRICHED_METADATA_KEYS).toEqual(['aws_idle_estimate', 'aws_rightsizing_signal']);
    expect(contract.SERVER_ONLY_METADATA_KEYS).toEqual(['c4b_server_identity', 'f1_default']);
    expect(contract.C4B_DISPLAY_METADATA_KEYS).toEqual(['devcontrol_low_activity']);
    for (const key of [...contract.SERVER_ONLY_METADATA_KEYS, ...contract.AWS_ENRICHED_METADATA_KEYS]) expect(contract.PUBLIC_METADATA_KEYS.has(key)).toBe(false);
  });
});
