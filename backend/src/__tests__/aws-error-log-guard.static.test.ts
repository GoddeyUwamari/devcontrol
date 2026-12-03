/**
 * S-1 (review-logs/connect/ce-not-ready-stage-a.md §5): no backend log call may write an
 * error that can come from an AWS call in any form but utils/aws-error-log.ts's. An AWS
 * error's message, stack and body carry role ARNs, account IDs and other customer values.
 *
 * What is scanned: every non-test .ts file under backend/src (no __tests__ folder, no
 * *.test.ts). In each, every `catch (e)` clause whose `try` block calls an AWS-reaching
 * function, and every `.catch((e) => …)` on a chain that calls one. AWS-reaching means a
 * call whose callee's own name (the identifier, or the last property: `client.send` is
 * `send`) is in AWS_REACHING_CALLS below (the shared listing helper, client creation and
 * AssumeRole, and the service methods that let an AWS error reach their caller), is a
 * function or method of the same file whose body reaches AWS (followed to a fixpoint), or,
 * in a file that imports `@aws-sdk/*`, is the SDK's `send` (never Express's `res.send`) or a
 * `paginate*` paginator.
 *
 * What fails: inside such a handler, a console.* call argument that uses the caught
 * value `e` as
 *   - the value itself (`console.error('…', e)`, `e || 'x'`, `${e}`),
 *   - `e.message`, `e.stack`, `e.cause`, `e.$response` (or any property but the safe ones),
 *   - String(e), JSON.stringify(e), inspect(e) / util.inspect(e),
 *   - an argument to any other call, unless the callee is the shared formatter or a
 *     predicate / name reader (SAFE_CALLEE).
 * Reading `e.name`, `e.code`, `e.Code`, `e.$metadata`, `e.$fault`, and `e instanceof X`,
 * are allowed: they are not AWS's text.
 *
 * What it does not see (kept narrow on purpose, so unrelated logs are not flagged): a
 * message copied into another variable first, a handler whose try calls an AWS-reaching
 * function under a name not in the list, and logs outside a catch handler. The call
 * sites changed for S-1 that sit behind such indirection are pinned by their own tests.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const BACKEND_SRC = path.join(__dirname, '..');

/** Calls that can throw an AWS SDK error (or one carrying its message) to their caller. */
export const AWS_REACHING_CALLS: ReadonlySet<string> = new Set([
  // The SDK and the shared helpers around it.
  'send',
  'listAllPages',
  'fetchMetricDataBatchWithStatus',
  'describeAllMetricAlarms',
  'createClients',
  'createForOrg',
  'assumeRoleAsPlatform',
  // Service methods that rethrow an AWS error unchanged.
  'fetchMonthlyCosts',
  'fetchMonthlyCostsWithConnection',
  'fetchCostTrend',
  'fetchNinetyDayTrendWithConnection',
  'discoverAllResources',
  'discoverOrJoin',
  'analyzeAllResources',
  'getMetrics',
  'evaluateSloById',
  'evaluateAllSlos',
  'checkIAMSecurity',
  'checkSecurityGroups',
  'getActiveFindingsPaged',
  'getEnabledStandards',
]);

const PAGINATOR = /^paginate[A-Z]/;

/** Callees that may receive the caught value: the formatter, and predicates or name readers. */
const SAFE_CALLEE = /^(awsErrorForLog|awsErrorLogFields|errorStackFrames|sanitisedErrorName|errorNameOf|errorName|logSafeName|is[A-Z]\w*|classify\w*|\w*Status(Of)?|abortIfLeaseLost)$/;
/** Error fields that are not AWS's text: the SDK's name/code/metadata, and DevControl's own `reason` / `kind` codes. */
const SAFE_PROPERTIES: ReadonlySet<string> = new Set(['name', 'code', 'Code', '$metadata', '$fault', 'httpStatusCode', 'requestId', 'attempts', 'reason', 'kind']);
const UNSAFE_CALLEE = /^(String|stringify|inspect)$/;

function calleeName(call: ts.CallExpression): string | null {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return null;
}

/** Express's `res.send(...)` (and the like) is not the SDK's `send`. */
const NON_AWS_SEND_RECEIVER = /^(res|response|reply|socket|ws)$/;

function isHttpReply(call: ts.CallExpression): boolean {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'send') return false;
  let receiver: ts.Expression = callee.expression;
  // res.status(500).send(...): the receiver chain starts at `res`.
  while (ts.isCallExpression(receiver) && ts.isPropertyAccessExpression(receiver.expression)) receiver = receiver.expression.expression;
  return ts.isIdentifier(receiver) && NON_AWS_SEND_RECEIVER.test(receiver.text);
}

interface FileScope {
  /** The file imports the AWS SDK: its `send(...)` and `paginate*(...)` calls are the SDK's. */
  importsSdk: boolean;
  /** Functions and methods declared in this file whose bodies reach AWS (found to a fixpoint). */
  localAwsCalls: ReadonlySet<string>;
}

function isAwsReachingCall(call: ts.CallExpression, scope: FileScope): boolean {
  const name = calleeName(call);
  if (!name) return false;
  if (name === 'send') return scope.importsSdk && !isHttpReply(call);
  if (PAGINATOR.test(name)) return scope.importsSdk;
  return AWS_REACHING_CALLS.has(name) || scope.localAwsCalls.has(name);
}

function reachesAws(node: ts.Node, scope: FileScope): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n) && isAwsReachingCall(n, scope)) { found = true; return; }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/** The named functions, methods and function-valued consts of a file, with their bodies. */
function localFunctions(sf: ts.SourceFile): Array<{ name: string; body: ts.Node }> {
  const out: Array<{ name: string; body: ts.Node }> = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name && ts.isIdentifier(n.name) && n.body) out.push({ name: n.name.text, body: n.body });
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      out.push({ name: n.name.text, body: n.initializer.body });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function fileScope(sf: ts.SourceFile): FileScope {
  const importsSdk = sf.statements.some((st) => ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text.startsWith('@aws-sdk/'));
  const local = new Set<string>();
  const functions = localFunctions(sf);
  for (let changed = true; changed;) {
    changed = false;
    for (const { name, body } of functions) {
      if (!local.has(name) && reachesAws(body, { importsSdk, localAwsCalls: local })) { local.add(name); changed = true; }
    }
  }
  return { importsSdk, localAwsCalls: local };
}

function isConsoleCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === 'console';
}

/** The expression a use of the identifier sits in, above any type-only wrapper. */
function outerOf(node: ts.Node): ts.Node {
  let n = node;
  while (n.parent && (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isTypeAssertionExpression(n.parent))) n = n.parent;
  return n;
}

/** Why this use of the caught value in a log argument is unsafe, or null when it is safe. */
function unsafeUse(id: ts.Identifier): string | null {
  const outer = outerOf(id);
  const parent = outer.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === outer) {
    return SAFE_PROPERTIES.has(parent.name.text) ? null : `.${parent.name.text}`;
  }
  if (ts.isElementAccessExpression(parent) && parent.expression === outer) return '[…]';
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && parent.left === outer) return null;
  if (ts.isCallExpression(parent) && parent.arguments.includes(outer as ts.Expression)) {
    if (isConsoleCall(parent)) return 'the value itself';
    const name = calleeName(parent);
    if (name && UNSAFE_CALLEE.test(name)) return `${name}()`;
    return name && SAFE_CALLEE.test(name) ? null : `${name ?? 'call'}()`;
  }
  return 'the value itself';
}

export interface GuardViolation {
  site: string;
  use: string;
}

/** The violations in one source file (exported for the self-check below). */
export function scanForUnsafeAwsErrorLogs(fileLabel: string, source: string): GuardViolation[] {
  const sf = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.Latest, true);
  const violations: GuardViolation[] = [];

  const checkHandler = (binding: string, body: ts.Node): void => {
    const visit = (n: ts.Node): void => {
      // A nested handler that rebinds the same name is checked on its own.
      if (ts.isCatchClause(n) && n !== body) return;
      if (isConsoleCall(n)) {
        for (const arg of n.arguments) {
          const walk = (x: ts.Node): void => {
            if (ts.isIdentifier(x) && x.text === binding && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)) {
              const use = unsafeUse(x);
              if (use) {
                const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
                violations.push({ site: `${fileLabel}:${line + 1}`, use: `${binding} (${use})` });
              }
            }
            ts.forEachChild(x, walk);
          };
          walk(arg);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
  };

  const scope = fileScope(sf);
  const visit = (n: ts.Node): void => {
    if (ts.isTryStatement(n) && n.catchClause?.variableDeclaration && ts.isIdentifier(n.catchClause.variableDeclaration.name) && reachesAws(n.tryBlock, scope)) {
      checkHandler(n.catchClause.variableDeclaration.name.text, n.catchClause.block);
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'catch' && reachesAws(n.expression.expression, scope)) {
      const handler = n.arguments[0];
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) && handler.parameters[0] && ts.isIdentifier(handler.parameters[0].name)) {
        checkHandler(handler.parameters[0].name.text, handler.body);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return violations;
}

function backendSourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(full);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  walk(BACKEND_SRC);
  return out.sort();
}

describe('AWS error logging guard (S-1)', () => {
  it('no log call in a handler for an AWS-reaching call writes the raw error, its message or its stack', () => {
    const violations = backendSourceFiles().flatMap((file) =>
      scanForUnsafeAwsErrorLogs(path.relative(BACKEND_SRC, file), fs.readFileSync(file, 'utf8'))
    );
    expect(violations).toEqual([]);
  });

  it('scans the AWS-calling files: the three S-1 call sites are in handlers it checks', () => {
    const checked = (file: string, needle: string): boolean => {
      const source = fs.readFileSync(path.join(BACKEND_SRC, file), 'utf8');
      // Put the old, raw form back at the call site: the guard must flag it.
      const mutated = source.replace(needle, needle.replace(/awsErrorForLog\((\w+)\)/, '$1'));
      expect(mutated).not.toBe(source);
      return scanForUnsafeAwsErrorLogs(file, mutated).length > 0;
    };
    expect(checked('services/aws-cost.service.ts', "console.error('Error fetching monthly costs:', awsErrorForLog(error))")).toBe(true);
    expect(checked('routes/aws.routes.ts', "console.error('Error fetching monthly costs:', awsErrorForLog(error))")).toBe(true);
    expect(checked('controllers/stats.controller.ts', "console.error('Error fetching cost trend:', awsErrorForLog(error));")).toBe(true);
  });

  describe('self-check on small sources', () => {
    const SDK = "import { X } from '@aws-sdk/client-ec2';\n";
    const wrap = (handler: string, tryBody = 'await client.send(new X());') =>
      `${SDK}async function f(client: any) { try { ${tryBody} } catch (err: any) { ${handler} } }`;

    it.each([
      ["console.error('x', err)", 'err (the value itself)'],
      ["console.error('x', err.message)", 'err (.message)'],
      ["console.error('x', err?.message || err)", 'err (.message)'],
      ["console.error(`x ${err}`)", 'err (the value itself)'],
      ["console.error('x', err.stack)", 'err (.stack)'],
      ["console.error('x', String(err))", 'err (String())'],
      ["console.error('x', JSON.stringify(err))", 'err (stringify())'],
      ["console.error('x', util.inspect(err))", 'err (inspect())'],
      ["console.error('x', (err as Error).message)", 'err (.message)'],
      ["console.error('x', regionSafe(err.message, errorNameOf(err)))", 'err (.message)'],
      ["console.error('x', { name: err.name, message: err.message })", 'err (.message)'],
    ])('flags %s', (handler, use) => {
      expect(scanForUnsafeAwsErrorLogs('f.ts', wrap(handler)).map((v) => v.use)).toContain(use);
    });

    it.each([
      "console.error('x', awsErrorForLog(err))",
      "console.error('x', err.name)",
      "console.error('x', (err as Error)?.name ?? 'Error')",
      "console.error('x', err instanceof Error ? err.name : 'unknown error')",
      "console.error('x', isAccessDenied(err) ? 'denied' : 'failed', errorName(err))",
      "console.error('x', errorStackFrames(err))",
      "console.error('x', err?.$metadata?.httpStatusCode)",
    ])('allows %s', (handler) => {
      expect(scanForUnsafeAwsErrorLogs('f.ts', wrap(handler))).toEqual([]);
    });

    it('checks .catch handlers on an AWS-reaching chain, and ignores handlers for other work', () => {
      expect(scanForUnsafeAwsErrorLogs('f.ts', "svc.discoverAllResources(id).catch((e) => console.error('x', e));")).toHaveLength(1);
      expect(scanForUnsafeAwsErrorLogs('f.ts', "repo.markFailed(id).catch((e) => console.error('x', e));")).toEqual([]);
      expect(scanForUnsafeAwsErrorLogs('f.ts', wrap("console.error('x', err)", 'await pool.query("select 1");'))).toEqual([]);
      expect(scanForUnsafeAwsErrorLogs('f.ts', wrap("console.error('x', err)", 'for await (const p of paginateDescribeVolumeStatus(c, {})) use(p);'))).toHaveLength(1);
    });

    it('follows a function of the same file that calls AWS, and ignores send() in a file without the SDK', () => {
      const local = `${SDK}async function readAll(c: any) { return c.send(new X()); }\nasync function f(c: any) { try { await readAll(c); } catch (err) { console.error('x', err); } }`;
      expect(scanForUnsafeAwsErrorLogs('f.ts', local)).toHaveLength(1);
      const noSdk = "async function f(m: any) { try { await m.emails.send({}); } catch (err) { console.error('x', err); } }";
      expect(scanForUnsafeAwsErrorLogs('f.ts', noSdk)).toEqual([]);
      const reply = `${SDK}async function f(res: any) { try { res.status(200).send('ok'); } catch (err) { console.error('x', err); } }`;
      expect(scanForUnsafeAwsErrorLogs('f.ts', reply)).toEqual([]);
    });
  });
});
