/**
 * PR-P2 (founder decision D1): a tripwire for routes that answer with a caught error's own
 * text. It catches the common forms below and misses others, so a pass is not proof. An AWS
 * error's message names the role ARN and the account ID, and nobody may read it, owners
 * included. A failed request is answered with services/error-reference.ts's code, fixed
 * text and reference.
 *
 * What is scanned: every non-test .ts file in routes/ and controllers/. In each, every
 * `catch (e)` clause and every `.catch((e) => …)` handler. What fails: an argument of
 * `.json(…)`, `.send(…)`, `.write(…)` or `.end(…)` in it that carries
 *   - `e.message`, `e.stack`, `e.cause` or `e.toString()`,
 *   - `e` itself, or String(e) / JSON.stringify(e) / a template holding it,
 *   - a variable the handler set from one of those.
 * Passing `e` to another function is allowed (publicMessage(err, …), errorResponse(…)):
 * the function decides, and has its own tests. So is only testing the text
 * (`e.message.includes(…)`, a comparison, a condition).
 *
 * BASELINE lists the files that still do it: PR-P2's inventory items 7, 8 and 9, none
 * an AWS path as traced there. A count may only go down, and no file may be added.
 * Every other file must have none of the forms it catches.
 *
 * What it does not see (PR-P2 review, L1; for PR-P3), among others: text passed through a
 * helper or next(e), set on a body, header or redirect, taken from a destructured catch
 * parameter or `.then`'s second argument, sent after the handler, or carried in a service's
 * result; `res.jsonp`; `e.response.data`; and any file outside the two folders.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.join(__dirname, '..');
const ANSWERS = new Set(['json', 'send', 'write', 'end']);
const TEXT_PROPERTIES = new Set(['message', 'stack', 'cause', 'toString']);
const TESTS_TEXT = new Set(['includes', 'startsWith', 'endsWith', 'match', 'test', 'indexOf', 'search']);

/** Whether evaluating `node` can give the caught value's text; `tainted` are the names that hold the error or its text. */
function carriesText(node: ts.Node, error: string, tainted: ReadonlySet<string>): boolean {
  const inner = (n: ts.Node) => carriesText(n, error, tainted);
  if (ts.isIdentifier(node)) return node.text === error || tainted.has(node.text);
  if (ts.isPropertyAccessExpression(node)) {
    if (ts.isIdentifier(node.expression) && node.expression.text === error) return TEXT_PROPERTIES.has(node.name.text);
    return inner(node.expression);
  }
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
    return inner(node.expression);
  }
  if (ts.isConditionalExpression(node)) return inner(node.whenTrue) || inner(node.whenFalse);
  if (ts.isBinaryExpression(node)) {
    const valued = [ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken];
    return valued.includes(node.operatorToken.kind) && (inner(node.left) || inner(node.right));
  }
  if (ts.isPropertyAssignment(node)) return inner(node.initializer);
  if (ts.isShorthandPropertyAssignment(node)) return inner(node.name);
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      if (TESTS_TEXT.has(callee.name.text)) return false;
      // err.message.slice(…), JSON.stringify(err)
      return inner(callee) || (callee.name.text === 'stringify' && node.arguments.some(inner));
    }
    return ts.isIdentifier(callee) && callee.text === 'String' && node.arguments.some(inner);
  }
  if (ts.isFunctionLike(node)) return false;
  let found = false;
  ts.forEachChild(node, (child) => { found = found || inner(child); });
  return found;
}

function violationsInHandler(error: string, body: ts.Node, sf: ts.SourceFile): string[] {
  // A cast copy (`const e = err as Error`) is the error; `const message = err.message` holds its text.
  const tainted = new Set<string>();
  for (let size = -1; size !== tainted.size;) {
    size = tainted.size;
    const collect = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && carriesText(n.initializer, error, tainted)) tainted.add(n.name.text);
      if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer && carriesText(n.initializer, error, tainted)) {
        for (const element of n.name.elements) if (TEXT_PROPERTIES.has((element.propertyName ?? element.name).getText(sf))) tainted.add(element.name.getText(sf));
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && carriesText(n.right, error, tainted)) tainted.add(n.left.text);
      ts.forEachChild(n, collect);
    };
    collect(body);
  }
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ANSWERS.has(n.expression.name.text)
      && n.arguments.some((argument) => carriesText(argument, error, tainted))) {
      out.push(`line ${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return out;
}

export function routeErrorTextViolations(source: string): string[] {
  const sf = ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, true);
  const out = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isCatchClause(n) && n.variableDeclaration && ts.isIdentifier(n.variableDeclaration.name)) {
      violationsInHandler(n.variableDeclaration.name.text, n.block, sf).forEach((v) => out.add(v));
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'catch') {
      const handler = n.arguments[0];
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) && handler.parameters[0] && ts.isIdentifier(handler.parameters[0].name)) {
        violationsInHandler(handler.parameters[0].name.text, handler.body, sf).forEach((v) => out.add(v));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...out];
}

const BASELINE: Readonly<Record<string, number>> = {
  // Item 7: custom compliance (no AWS client).
  'controllers/compliance-frameworks.controller.ts': 11,
  // Item 8: SOC 2.
  'routes/soc2.routes.ts': 3,
  'routes/soc2-customer-evidence.routes.ts': 7,
  // Item 9, the next PR.
  'controllers/alert-config.controller.ts': 1,
  'controllers/alert-history.controller.ts': 10,
  'controllers/auth.controller.ts': 9,
  'controllers/dependencies.controller.ts': 6,
  'controllers/dora-metrics.controller.ts': 1,
  'controllers/organization.controller.ts': 9,
  'controllers/prometheus.controller.ts': 4,
  'controllers/risk-score.controller.ts': 2,
  'controllers/scheduled-reports.controller.ts': 8,
  'controllers/stripe.controller.ts': 12,
  'controllers/usage.controller.ts': 1,
  'routes/anomalies.routes.ts': 6,
  'routes/custom-anomaly-rules.routes.ts': 3,
  'routes/logs.routes.ts': 2,
  // Create, update and delete only: database and validation errors. The evaluation reads CloudWatch and is clean.
  'routes/slo.routes.ts': 3,
  // Not in the inventory, found by this guard; neither calls AWS.
  'controllers/cost-recommendations.controller.ts': 1,
  'routes/metrics.routes.ts': 1,
};

const files = ['routes', 'controllers'].flatMap((dir) =>
  (fs.readdirSync(path.join(SRC, dir), { recursive: true }) as string[])
    .filter((file) => file.endsWith('.ts') && !file.includes('__tests__') && !file.endsWith('.test.ts'))
    .map((file) => path.join(dir, file)));

describe('no route answers with a caught error\'s text', () => {
  it('scans the routes and controllers', () => {
    expect(files.length).toBeGreaterThan(80);
    expect(files).toEqual(expect.arrayContaining(['routes/security-hub.routes.ts', 'routes/services.routes.ts', 'routes/remediation.routes.ts', 'controllers/infrastructure.controller.ts', 'controllers/cost-recommendations.controller.ts']));
  });

  it.each(files)('%s', (file) => {
    const found = routeErrorTextViolations(fs.readFileSync(path.join(SRC, file), 'utf8'));
    // Fewer than the baseline: lower the number there, so it can't come back.
    expect({ file, count: found.length, at: found }).toEqual({ file, count: BASELINE[file] ?? 0, at: found });
  });
});

it('every baseline file exists, and none is an AWS path PR-P2 covers', () => {
  expect(Object.keys(BASELINE).filter((file) => !files.includes(file))).toEqual([]);
  for (const covered of ['routes/security-hub.routes.ts', 'routes/services.routes.ts', 'routes/remediation.routes.ts', 'controllers/infrastructure.controller.ts']) {
    expect(BASELINE).not.toHaveProperty([covered]);
  }
});

describe('the guard itself', () => {
  const inCatch = (code: string) => `async function h(req, res) { try { await f(); } catch (error) { ${code} } }`;
  it.each([
    'res.status(500).json({ error: error.message });',
    'res.status(502).json({ error: `AWS API error: ${error.message || "x"}` });',
    'res.json({ error: error instanceof Error ? error.message : "Unknown error" });',
    'res.json({ error: (error as Error).message });',
    'const e = error as Error; res.json({ error: e.message });',
    'const message = error instanceof Error ? error.message : String(error); res.json({ message });',
    'const { message } = error as Error; res.json({ error: message });',
    'const response = { success: false, error: error.message }; res.status(500).json(response);',
    'let text = "x"; text = error.message; res.send(text);',
    'res.json({ error });',
    'res.send(String(error));',
    'res.write(`data: ${JSON.stringify({ error: error.message })}`);',
    'res.json({ error: error.message.slice(0, 100) });',
    'res.json({ details: { stack: error.stack } });',
  ])('refuses %s', (code) => expect(routeErrorTextViolations(inCatch(code))).toHaveLength(1));

  it('refuses it in a promise handler', () => {
    expect(routeErrorTextViolations('f().catch((err: any) => res.json({ error: err.message }));')).toHaveLength(1);
  });

  it.each([
    'res.status(500).json(errorResponse(reportError("surface", error)));',
    'res.status(error.message.includes("not found") ? 404 : 500).json({ error: "Failed" });',
    'res.json({ error: error.message.includes("not found") ? "Not found" : "Failed" });',
    'res.json({ error: publicMessage(error, "Failed") });',
    'const { code, reference } = reportError("surface", error); res.json({ error: "Failed", code, reference });',
    'console.error("x", error.message); res.json({ error: "Failed" });',
    'res.json({ code: error.code });',
  ])('allows %s', (code) => expect(routeErrorTextViolations(inCatch(code))).toEqual([]));
});
