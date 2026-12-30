/**
 * No code outside classifyAwsFailure (services/aws-connection-failure.ts) decides that an AWS
 * connection is broken (PR-P2b). Read from the source of every backend and frontend file, so a
 * new route, service or job can't bring back its own rule:
 *
 *   1. No string or regular expression with the AWS_NOT_CONNECTED text, which is how the old
 *      code told a failed role from a missing account.
 *   2. A try, a .catch() or a .then(ok, failed) that uses the connection (createClients,
 *      createForOrg, assumeAccountRole) rethrows, or asks the shared rule and uses its answer.
 *      Whatever a handler caught, and through whatever helper, it says "not connected" only
 *      under a condition the shared rule (or the missing-account class) decided, and no route
 *      or controller looks for AWS's AccessDenied itself.
 *   3. sts:AssumeRole into a customer's role and the mark on its errors are used only where
 *      they are today. ONE function writes a connection's stored health (applyAssumeOutcome),
 *      only from an answer classifyAwsFailure gave; the account row's own status has its two
 *      lifecycle writes (Connect, workspace deletion) and no other.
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
/** A place that handles a failure: a catch block, or the function a promise's .catch or .then gets. */
interface Handler { tried: ts.Node; body: ts.Node | null; at: ts.Node }
function handlers(source: ts.SourceFile): Handler[] {
  const out: Handler[] = [];
  visit(source, (node) => {
    if (ts.isTryStatement(node) && node.catchClause) out.push({ tried: node.tryBlock, body: node.catchClause.block, at: node.catchClause });
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const name = node.expression.name.text;
    const handler = name === 'catch' ? node.arguments[0] : name === 'then' ? node.arguments[1] : undefined;
    if (handler) out.push({ tried: node.expression.expression, body: ts.isArrowFunction(handler) || ts.isFunctionExpression(handler) ? handler.body : handler, at: handler });
  });
  return out;
}
const inLog = (node: ts.Node, within: ts.Node): boolean => {
  for (let up = node.parent; up && up !== within.parent; up = up.parent) if (ts.isCallExpression(up) && /^(console|log|logger)\b/.test(up.expression.getText())) return true;
  return false;
};
/** Whether `body` calls one of `asked` and does something with the answer other than logging it. */
function asks(body: ts.Node, asked: ReadonlySet<string>): boolean {
  let ok = false;
  visit(body, (node) => {
    if (!asked.has(calledName(node) ?? '') || inLog(node, body)) return;
    let up = node.parent;
    while (ts.isParenthesizedExpression(up) || ts.isPropertyAccessExpression(up) || ts.isAwaitExpression(up) || ts.isVoidExpression(up)) up = up.parent;
    if (ts.isExpressionStatement(up)) return;
    if (!ts.isVariableDeclaration(up)) { ok = true; return; }
    const declared = new Set<string>();
    visit(up.name, (name) => { if (ts.isIdentifier(name)) declared.add(name.text); });
    visit(body, (use) => { if (ts.isIdentifier(use) && declared.has(use.text) && !(use.pos >= up.pos && use.end <= up.end) && !inLog(use, body)) ok = true; });
  });
  return ok;
}
/** Rule 2: the lines of a handler of a failed use of the connection that neither rethrows nor asks. */
function silentCatches(file: string, text: string): number[] {
  const source = parse(file, text);
  return handlers(source).flatMap(({ tried, body, at }) => {
    let uses = false;
    visit(tried, (inner) => { if (USES_CONNECTION.has(calledName(inner) ?? '')) uses = true; });
    if (!uses) return [];
    if (body && ts.isIdentifier(body) && ASKS.has(body.text)) return [];
    if (body && asks(body, ASKS)) return [];
    // Its last statement rethrows whatever was not handled before it.
    const last = body && ts.isBlock(body) ? body.statements.at(-1) : undefined;
    return last && ts.isThrowStatement(last) ? [] : [source.getLineAndCharacterOfPosition(at.getStart()).line + 1];
  });
}

/** What may decide that a caught failure is about the connection: the shared rule, or the class of an account that isn't there. */
const DECIDES = new Set([...ASKS, 'isAwsAccountNotConnected', 'isStoredConnectionFailure']);
const CLAIM_TEXT = /\bnot connected\b|\bnot_connected\b|\breconnect\b|\bconnection_failed\b/i;
const isClaim = (node: ts.Node): boolean =>
  (ts.isPropertyAssignment(node) && node.name.getText() === 'connected' && node.initializer.kind === ts.SyntaxKind.FalseKeyword)
  || (ts.isIdentifier(node) && /NOT_CONNECTED/.test(node.text))
  || (isText(node) && CLAIM_TEXT.test(node.text));
/** Rule 2: the lines of a handler that says "not connected" without a condition the shared rule decided. */
function ownVerdicts(file: string, text: string): number[] {
  const source = parse(file, text);
  const lines = new Set<number>();
  for (const { body } of handlers(source)) {
    if (!body) continue;
    // Names that hold the shared rule's answer: const failure = classifyAwsFailure(e), const { code } = ...
    const answers = new Set<string>();
    visit(body, (node) => {
      if (!ts.isVariableDeclaration(node) || !node.initializer) return;
      let decided = false;
      visit(node.initializer, (inner) => { if (DECIDES.has(calledName(inner) ?? '')) decided = true; });
      if (decided) visit(node.name, (name) => { if (ts.isIdentifier(name)) answers.add(name.text); });
    });
    const decides = (condition: ts.Node) => {
      let found = false;
      visit(condition, (node) => { if (DECIDES.has(calledName(node) ?? '') || (ts.isIdentifier(node) && (answers.has(node.text) || node.text === 'AwsAccountNotConnectedError'))) found = true; });
      return found;
    };
    visit(body, (node) => {
      if (!isClaim(node) || inLog(node, body)) return;
      for (let up: ts.Node = node; up !== body.parent; up = up.parent) {
        const condition = ts.isIfStatement(up) ? up.expression : ts.isConditionalExpression(up) ? up.condition
          : ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? up.left : ts.isSwitchStatement(up) ? up.expression : null;
        if (condition && decides(condition)) return;
      }
      lines.add(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    });
  }
  return [...lines];
}

/** The SQL a file holds: each string, template (`${}` for a value) or concatenation, whole, with the function it is in. */
function statements(file: string, text: string): Array<{ sql: string; in: string }> {
  const flat = (node: ts.Node): string => {
    if (ts.isParenthesizedExpression(node)) return flat(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return flat(node.left) + flat(node.right);
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span) => `${flat(span.expression)}${span.literal.text}`).join('');
    return ts.isStringLiteralLike(node) ? node.text : '${}';
  };
  const out: Array<{ sql: string; in: string }> = [];
  const walk = (node: ts.Node, inside: string) => {
    const name = (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name ? node.name.getText() : inside;
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) out.push({ sql: flat(node), in: name });
    else ts.forEachChild(node, (child) => walk(child, name));
  };
  walk(parse(file, text), '');
  return out;
}
const HEALTH_COLUMN = /\b(health_state|failing_since|lost_at|consecutive_role_failures|last_attempt_result|last_conclusive_at|last_ok_at|classified_role_failures)\b/i;
/** A write aimed at `table`, or at a table named only when it runs. */
const writesTo = (table: string) => new RegExp(String.raw`\b(UPDATE|INSERT\s+INTO|MERGE\s+INTO|COPY)\s+(ONLY\s+)?("?public"?\.)?("?${table}\b|"?\$\{\})`, 'i');
/** Rule 3: every place that writes a health column of aws_connection_checks. */
const healthWrites = (file: string, text: string): string[] =>
  !HEALTH_COLUMN.test(text) ? [] : statements(file, text).filter(({ sql }) => writesTo('aws_connection_checks').test(sql) && HEALTH_COLUMN.test(sql)).map((found) => `${file} ${found.in}`);
/** Rule 3: every place that writes aws_accounts.status. */
const statusWrites = (file: string, text: string): string[] =>
  !/status/i.test(text) ? [] : statements(file, text).filter(({ sql }) => {
    if (!writesTo('aws_accounts').test(sql)) return false;
    const set = /\bSET\b([\s\S]*?)(\bWHERE\b|\bRETURNING\b|$)/i.exec(sql)?.[1] ?? '';
    const columns = /\bINSERT\s+INTO[^(]*\(([^)]*)\)/i.exec(sql)?.[1] ?? '';
    return /(^|[\s,("])status"?\s*[=,)]/i.test(set) || /(^|[\s,"])status\b/i.test(columns);
  }).map((found) => `${file} ${found.in}`);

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
  it('no handler decides "not connected" by itself, whatever it caught', () => {
    expect(backend.flatMap(({ file, text }) => ownVerdicts(file, text).map((line) => `${file}:${line}`))).toEqual([]);
  });
  it("no route or controller looks for AWS's AccessDenied", () => {
    expect(filesWhere((file, text) => /^(routes|controllers)\//.test(file) && text.includes('AccessDenied') && ((source) => {
      let found = false;
      visit(source, (node) => { if (isText(node) && /AccessDenied/.test(node.text)) found = true; });
      return found;
    })(parse(file, text)))).toEqual([]);
  });
  describe("the review's ways around it (M2)", () => {
    const route = (body: string) => `router.get('/x', async (req, res) => { ${body} });`;
    it('1: .catch() instead of a try', () => {
      expect(silentCatches('a.ts', route("const c = await AWSClientFactory.createClients(org).catch(() => null); if (!c) res.json({ connected: false });"))).toHaveLength(1);
      expect(silentCatches('a.ts', route('const c = await createClients(org).then((x) => x, () => null);'))).toHaveLength(1);
      expect(silentCatches('a.ts', route('const c = await createClients(org).catch((e) => { throw e; });'))).toEqual([]);
      expect(silentCatches('a.ts', route('const f = await createClients(org).catch((e) => classifyAwsFailure(e));'))).toEqual([]);
    });
    it('2: asking the shared rule and ignoring the answer', () => {
      for (const ignored of ['publicErrorCode(e);', 'void publicErrorCode(e);', 'const code = publicErrorCode(e);', "console.error('x', publicErrorCode(e));", 'const { code } = classifyAwsFailure(e); console.log(code);']) {
        const text = route(`try { await createClients(org); } catch (e) { ${ignored} res.json({ connected: false }); }`);
        expect(silentCatches('a.ts', text)).toHaveLength(1);
        expect(ownVerdicts('a.ts', text)).toHaveLength(1);
      }
    });
    it('3: through a helper, with its own rule', () => {
      const helper = (inCatch: string) => route(`try { await fetchCostTrend(org); } catch (e) { ${inCatch} }`);
      expect(ownVerdicts('a.ts', helper("if (e.name === 'AccessDenied') { res.json({ error: 'AWS is not connected' }); return; } throw e;"))).toHaveLength(1);
      expect(ownVerdicts('a.ts', helper("if (isAwsAccountNotConnected(e)) { x(); } res.status(409).json({ code: AWS_NOT_CONNECTED_CODE });"))).toHaveLength(1);
      expect(ownVerdicts('a.ts', helper('if (isAwsAccountNotConnected(e)) { res.status(409).json({ code: AWS_NOT_CONNECTED_CODE }); return; } throw e;'))).toEqual([]);
      expect(ownVerdicts('a.ts', helper("const failure = classifyAwsFailure(e); res.json({ reason: failure.class === 'connection_broken' ? 'connection_failed' : 'x' });"))).toEqual([]);
    });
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
  const REPOSITORY = 'repositories/aws-connection-checks.repository.ts';
  it('one function writes the stored health', () => {
    expect(backend.flatMap(({ file, text }) => healthWrites(file, text))).toEqual([`${REPOSITORY} applyAssumeOutcome`]);
  });
  it('the account row\'s own status is written by Connect and by the workspace deletion only: no failure ever sets it', () => {
    expect(backend.flatMap(({ file, text }) => statusWrites(file, text)).sort()).toEqual(['repositories/aws-accounts.repository.ts retireConnection', 'routes/aws.routes.ts connectAdmitted']);
  });
  it('workspace_aws_accounts has three writers: Connect, the workspace deletion, and the bill read, which never changes a row that exists', () => {
    const found = backend.flatMap(({ file, text }) => !/workspace_aws_accounts/.test(text) ? [] : statements(file, text).filter(({ sql }) => writesTo('workspace_aws_accounts').test(sql) && /workspace_aws_accounts/.test(sql)).map((w) => ({ ...w, file })));
    expect(found.map((w) => `${w.file} ${w.in}`).sort()).toEqual(['recordBilledAccounts', 'recordConnectedAccount', 'retireConnection'].map((name) => `repositories/aws-accounts.repository.ts ${name}`));
    const billed = found.find((w) => w.in === 'recordBilledAccounts')!.sql;
    expect(billed).toMatch(/ON CONFLICT \(organization_id, aws_account_id\) DO NOTHING/);
    expect(billed).not.toMatch(/\bUPDATE\b/i);
    expect(filesWhere((file, text) => file !== 'repositories/aws-accounts.repository.ts' && names(file, text, 'recordBilledAccounts'))).toEqual(['services/linked-account-recorder.ts']);
    expect(filesWhere((file, text) => file !== 'services/linked-account-recorder.ts' && names(file, text, 'recordLinkedAccounts'))).toEqual(['services/aws-cost.service.ts']);
  });
  it('no trigger, function or rule written in the app or its migrations sets either', () => {
    const sql = ['database', 'backend/migrations'].map((dir) => path.join(REPO, dir)).filter((dir) => fs.existsSync(dir)).flatMap((dir) =>
      (fs.readdirSync(dir, { recursive: true }) as string[]).filter((file) => file.endsWith('.sql')).map((file) => ({ file, text: fs.readFileSync(path.join(dir, file), 'utf8').replace(/--.*$/gm, '') })));
    expect(sql.length).toBeGreaterThan(0);
    const sets = (text: string) => (writesTo('aws_connection_checks').test(text) && HEALTH_COLUMN.test(text)) || /\bUPDATE\s+(ONLY\s+)?("?public"?\.)?"?aws_accounts\b[^;]*\bSET\b[^;]*\bstatus\s*=/i.test(text)
      || (/\bCREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|FUNCTION|RULE)\b/i.test(text) && (/\bNEW\.(health_state|failing_since|lost_at|consecutive_role_failures)\s*:?=/i.test(text)));
    expect(sql.filter(({ text }) => sets(text)).map(({ file }) => file)).toEqual([]);
    expect(filesWhere((file, text) => /TRIGGER/.test(text) && statements(file, text).some((found) => /\bCREATE\s+(OR\s+REPLACE\s+)?(CONSTRAINT\s+)?TRIGGER\b/i.test(found.sql)))).toEqual([]);
  });
  it("only these files call the writer or what wraps it (M2, the review's way 4)", () => {
    const callers = (name: string) => filesWhere((file, text) => file !== REPOSITORY && names(file, text, name));
    expect(callers('applyAssumeOutcome')).toEqual(['routes/aws.routes.ts']); // Connect, in the INSERT's own transaction
    expect(callers('saveCheckResults')).toEqual(['routes/aws.routes.ts']); // Connect, Check again
    expect(callers('recordAssumeOutcomeSoft')).toEqual(['services/connection-health-recorder.ts']); // a scan
    expect(callers('recordAssumeOutcome')).toEqual([]);
    expect(callers('nextHealth')).toEqual(['services/connection-health.ts']);
  });
  it('the writer takes only what classifyAwsFailure gave: checked when it runs, and nothing else can make one', () => {
    const repository = backend.find(({ file }) => file === REPOSITORY)!.text;
    expect(repository).toContain("if (!isClassifiedFailure(outcome.failure)) throw new Error(");
    const makes = (text: string) => /\bas\s+(unknown\s+as\s+)?AwsFailure\b|<AwsFailure>/.test(text);
    expect(filesWhere((_file, text) => makes(text))).toEqual(['services/aws-connection-failure.ts']);
    expect(filesWhere((file, text) => names(file, text, 'issued'))).toContain('services/aws-connection-failure.ts');
  });
  it('sees a direct write of either status, however it is spelled', () => {
    const query = (sql: string) => `export async function f(db) { await db.query(${sql}); }`;
    for (const sql of [
      "`UPDATE aws_connection_checks SET health_state = 'lost' WHERE organization_id = $1`", "'update public.aws_connection_checks set updated_at = now(), lost_at = now()'",
      "'UPDATE aws_connection_checks ' + `SET health_state = $1`", '`UPDATE ${TABLE} SET health_state = $1`', "`INSERT INTO aws_connection_checks (aws_account_id, health_state) VALUES ($1, 'lost')`",
      "`UPDATE aws_connection_checks SET scan_sources = jsonb_set(scan_sources, '{classified_role_failures}', $1)`",
    ]) expect(healthWrites('a.ts', query(sql))).toEqual(['a.ts f']);
    for (const sql of [
      "`UPDATE aws_accounts SET status = 'disconnected' WHERE org_id = $1`", '"UPDATE ONLY public.aws_accounts a SET region = $1, status = $2"', '`UPDATE ${table} SET status = $1`',
      "`INSERT INTO aws_accounts (org_id, status) VALUES ($1, 'active')`", "`UPDATE aws_accounts SET (region, status) = ($1, $2)`",
    ]) expect(statusWrites('a.ts', query(sql))).toEqual(['a.ts f']);
    expect(statusWrites('a.ts', query("`UPDATE aws_accounts SET region = $1 WHERE status = 'active'`"))).toEqual([]);
    expect(healthWrites('a.ts', query('`UPDATE aws_resources SET health_state = $1`'))).toEqual([]);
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
