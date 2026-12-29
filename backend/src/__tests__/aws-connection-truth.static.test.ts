/**
 * No code outside classifyAwsFailure (services/aws-connection-failure.ts) decides that an AWS
 * connection is broken (PR-P2b). Read from the source of every backend and frontend file, so a
 * new route, service or job can't bring back its own rule:
 *
 *   1. No string or regular expression with the AWS_NOT_CONNECTED text, which is how the old
 *      code told a failed role from a missing account.
 *   2. A try that uses the connection (createClients, createForOrg, assumeAccountRole) has a
 *      catch that rethrows or asks the shared rule.
 *   3. sts:AssumeRole into a customer's role, the mark on its errors and the stored health
 *      are each used only where they are today.
 *   4. No page says "check your AWS connection" by itself.
 *
 * Each allowed file has its reason beside it. An entry nothing needs any more fails too.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const BACKEND_SRC = path.join(__dirname, '..');
const REPO = path.join(BACKEND_SRC, '../..');

function sources(root: string): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['__tests__', 'node_modules', '.next'].includes(entry.name)) walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.(test|d)\.tsx?$/.test(entry.name)) {
        out.push({ file: path.relative(root === BACKEND_SRC ? BACKEND_SRC : REPO, full), text: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(root);
  return out;
}

const parse = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
function visit(node: ts.Node, fn: (node: ts.Node) => void): void {
  fn(node);
  ts.forEachChild(node, (child) => visit(child, fn));
}
const isText = (node: ts.Node): node is ts.LiteralLikeNode =>
  ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isRegularExpressionLiteral(node) || ts.isJsxText(node);
/** The called function's or method's own name. */
const calledName = (node: ts.Node): string | null => {
  if (!ts.isCallExpression(node)) return null;
  const target = node.expression;
  return ts.isIdentifier(target) ? target.text : ts.isPropertyAccessExpression(target) ? target.name.text : null;
};

/** Rule 1. */
function matchesTheText(file: string, text: string): boolean {
  let found = false;
  if (text.includes('AWS_NOT_CONNECTED')) visit(parse(file, text), (node) => { if (isText(node) && node.text.includes('AWS_NOT_CONNECTED')) found = true; });
  return found;
}

const USES_CONNECTION = new Set(['createClients', 'createForOrg', 'assumeAccountRole']);
/** The shared rule, or a function that asks it. */
const ASKS = new Set(['classifyAwsFailure', 'isConnectionBroken', 'isConnectionUseFailure', 'publicErrorCode', 'reportError', 'connectionFailure', 'storedFailure', 'fatalDiscoveryErrorMessage']);
/** Rule 2: the lines of a try that uses the connection and whose catch does neither. */
function silentCatches(file: string, text: string): number[] {
  const source = parse(file, text);
  const lines: number[] = [];
  visit(source, (node) => {
    if (!ts.isTryStatement(node) || !node.catchClause) return;
    let uses = false;
    visit(node.tryBlock, (inner) => { if (USES_CONNECTION.has(calledName(inner) ?? '')) uses = true; });
    if (!uses) return;
    let ok = false;
    visit(node.catchClause.block, (inner) => { if (ASKS.has(calledName(inner) ?? '')) ok = true; });
    // Its last statement rethrows whatever was not handled before it.
    const last = node.catchClause.block.statements.at(-1);
    if (last && ts.isThrowStatement(last)) ok = true;
    if (!ok) lines.push(source.getLineAndCharacterOfPosition(node.catchClause.getStart()).line + 1);
  });
  return lines;
}

/** Rule 3: files that call or name `name` in code. */
const names = (file: string, text: string, name: string): boolean => {
  let found = false;
  if (text.includes(name)) visit(parse(file, text), (node) => { if (ts.isIdentifier(node) && node.text === name) found = true; });
  return found;
};

const backend = sources(BACKEND_SRC);
const filesWhere = (test: (file: string, text: string) => boolean) => backend.filter(({ file, text }) => test(file, text)).map(({ file }) => file).sort();

describe('rule 1: nothing matches the AWS_NOT_CONNECTED text', () => {
  const ALLOWED: Record<string, string> = {
    'controllers/cost-recommendations.controller.ts': 'after connectionFailure() has answered every connection failure; what is left is a missing account (PR-P3 file)',
    'repositories/aws-accounts.repository.ts': 'defines the missing-account error',
    'services/audit-privacy.ts': 'names a stored audit error for display; classifyAwsFailure only uses its codes for an error AWS answered',
    'services/aws-client-factory.service.ts': "the failed-role error's own message, for the log",
    'services/aws-connection-failure.ts': "the missing-External-ID error's own message, for the log",
    'services/cost-run-failure.ts': 'reads rows an earlier release stored, never an error',
    'services/home-region.service.ts': 'an answer code of its own, decided from the account row',
  };
  it('only the allowed files hold it', () => {
    expect(filesWhere(matchesTheText)).toEqual(Object.keys(ALLOWED).sort());
  });
  it('sees strings, templates and patterns, and not comments or names', () => {
    expect(matchesTheText('a.ts', "if (e.message.startsWith('AWS_NOT_CONNECTED')) x();")).toBe(true);
    expect(matchesTheText('a.ts', 'const m = `AWS_NOT_CONNECTED: ${x}`;')).toBe(true);
    expect(matchesTheText('a.ts', 'if (/^AWS_NOT_CONNECTED/.test(m)) x();')).toBe(true);
    expect(matchesTheText('a.ts', '// AWS_NOT_CONNECTED\nimport { AWS_NOT_CONNECTED_CODE } from "./m";')).toBe(false);
  });
});

describe('rule 2: a failure to use the connection is rethrown or classed by the shared rule', () => {
  const ALLOWED: Record<string, string> = {
    'services/aws-client-factory.service.ts': 'validateCredentials() answers a boolean and nothing calls it (checked below)',
    'services/cloudwatch-alarms.service.ts': "answers 'failed' for every cause and 'not connected' only for the missing-account class, so it claims nothing about the connection",
  };
  it('no other file swallows one', () => {
    const silent = backend.flatMap(({ file, text }) => silentCatches(file, text).map((line) => `${file}:${line}`));
    expect(silent.filter((at) => !Object.keys(ALLOWED).some((file) => at.startsWith(`${file}:`)))).toEqual([]);
    for (const file of Object.keys(ALLOWED)) expect(silent.some((at) => at.startsWith(`${file}:`))).toBe(true);
  });
  it('validateCredentials() still has no caller', () => {
    expect(filesWhere((file, text) => names(file, text, 'validateCredentials'))).toEqual(['services/aws-client-factory.service.ts']);
  });
  it('sees a new route that decides by itself', () => {
    const route = (inCatch: string) => `router.get('/x', async (req, res) => { try { const c = await AWSClientFactory.createClients(org); } catch (err) { ${inCatch} } });`;
    expect(silentCatches('a.ts', route("res.status(409).json({ error: 'not connected' });"))).toHaveLength(1);
    expect(silentCatches('a.ts', route("if (err.name === 'AccessDenied') { throw err; } res.json({ connected: false });"))).toHaveLength(1);
    expect(silentCatches('a.ts', route('res.status(503).json(errorResponse(reportError("x", err)));'))).toEqual([]);
    expect(silentCatches('a.ts', route('log(err); throw err;'))).toEqual([]);
  });
});

describe('rule 3: assuming the role, its mark and the stored health', () => {
  it('sts:AssumeRole into a customer role is called only here; each error it throws is marked', () => {
    expect(filesWhere((file, text) => names(file, text, 'assumeRoleAsPlatform'))).toEqual([
      'services/aws-client-factory.service.ts', 'services/aws-cost.service.ts', 'services/connect-role-check.ts', 'services/platform-sts.ts', 'services/remediation.service.ts']);
  });
  it('only the shared rule reads the mark', () => {
    expect(filesWhere((file, text) => names(file, text, 'isAssumeRoleError'))).toEqual(['services/aws-connection-failure.ts', 'services/platform-sts.ts']);
  });
  it('only the health repository writes the health columns', () => {
    const writes = /\b(health_state|consecutive_role_failures|failing_since|lost_at)\s*=\s*(\$|NULL|EXCLUDED)/i;
    expect(filesWhere((_file, text) => writes.test(text))).toEqual(['repositories/aws-connection-checks.repository.ts']);
  });
  it('what is recorded for a failure is classifyAwsFailure\'s answer', () => {
    const recorder = backend.find(({ file }) => file === 'services/connection-health-recorder.ts')!.text;
    expect(recorder).toContain('const { health: result } = classifyAwsFailure(error);\n  if (!result) return;');
  });
});

describe('rule 4: no page blames the connection by itself', () => {
  it('"check your AWS connection" is only in "Couldn\'t check your AWS connection" (the check itself failed)', () => {
    const blaming: string[] = [];
    for (const { file, text } of ['app', 'components', 'lib', 'hooks'].map((dir) => path.join(REPO, dir)).filter((dir) => fs.existsSync(dir)).flatMap(sources)) {
      if (!/check your aws connection/i.test(text)) continue;
      visit(parse(file, text), (node) => {
        if (isText(node) && /check your aws connection/i.test(node.text.replace(/couldn(&apos;|')t check your AWS connection/gi, ''))) blaming.push(file);
      });
    }
    expect(blaming).toEqual([]);
  });
});
