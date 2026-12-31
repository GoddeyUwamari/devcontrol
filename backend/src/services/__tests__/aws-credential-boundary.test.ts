/**
 * The AWS credential boundary, checked over the backend's own source.
 *
 * Invariant:
 *   1. Every AWS SDK client other than STS is constructed with explicit
 *      `credentials`, and those credentials are not the platform's own
 *      (nothing read from process.env). A client constructed without
 *      `credentials` would fall back to the SDK's default provider chain --
 *      the server's ambient identity -- for an organization's AWS operations.
 *   2. The platform's identity is never written into code: every STS client
 *      is constructed WITHOUT a `credentials` key, so the SDK's default chain
 *      resolves it (env keys in local development, the instance role in
 *      production). The platform key variables (process.env.AWS_ACCESS_KEY_ID
 *      / SECRET / SESSION_TOKEN) are read nowhere except a startup presence
 *      report, and a module that builds an STS client uses it for AssumeRole
 *      and nothing else.
 *      One exception, for one function (REMEDIATION_SIGN_IN below).
 *   3. No module opts into an SDK credential provider (fromEnv, fromIni, the
 *      node provider chain, ...).
 *
 * This reads the syntax tree of each source file, so it follows what is
 * passed to each constructor rather than counting occurrences: adding a
 * client is fine, adding one without the organization's credentials is not.
 * The checker itself is exercised against small good and bad samples first,
 * so a refactor cannot leave it passing vacuously.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SOURCE_ROOT = path.join(__dirname, '..', '..');
const PLATFORM_KEY_VARIABLES = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'];
/**
 * Modules that read the platform keys without building any AWS client: a
 * startup report of what is configured. It cannot sign a request.
 */
const PRESENCE_CHECK_ONLY = ['config/validateEnv.ts'];
const STS_PACKAGE = '@aws-sdk/client-sts';
const ALLOWED_STS_IMPORTS = ['STSClient', 'AssumeRoleCommand'];
/**
 * The one exception to rule 2 (founder ruling K-1, 2026-12-30), for this function of
 * this file only. Reason: the customer's remediation role trusts DevControl's own
 * remediation role, not the server's identity, so the sign-in goes through two roles.
 * The second AssumeRole must be signed with the first one's session, and
 * GetCallerIdentity then proves which account was reached. The credentials it gives an
 * STS client must be an AssumeRole answer; nothing else about the boundary is relaxed.
 * What it may assume is checked by the function itself (remediation-session.test.ts).
 */
const REMEDIATION_SIGN_IN = { file: 'services/platform-sts.ts', name: 'assumeRemediationRole', command: 'GetCallerIdentityCommand' };

interface Violation {
  file: string;
  line: number;
  problem: string;
}
interface Analysis {
  violations: Violation[];
  customerClients: number;
  stsClients: number;
  /** The STS clients of REMEDIATION_SIGN_IN, not counted in stsClients. */
  signInStsClients: number;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.(test|d)\.ts$/.test(entry.name) ? [full] : [];
  });
}

function analyze(file: string, text: string): Analysis {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const violations: Violation[] = [];
  const report = (node: ts.Node, problem: string) =>
    violations.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, problem });

  const signIn = file.split(path.sep).join('/') === REMEDIATION_SIGN_IN.file
    ? source.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === REMEDIATION_SIGN_IN.name) : undefined;
  const inSignIn = (node: ts.Node) => signIn !== undefined && node.pos >= signIn.pos && node.end <= signIn.end;
  /** Whether the exception's extra command is used by the sign-in function and nowhere else in the file. */
  const onlyInSignIn = (name: string): boolean => {
    let ok = signIn !== undefined && name === REMEDIATION_SIGN_IN.command;
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node)) return;
      if (ts.isIdentifier(node) && node.text === name && !inSignIn(node)) ok = false;
      ts.forEachChild(node, visit);
    };
    visit(source);
    return ok;
  };

  // name -> package, for everything imported from an AWS SDK client package.
  const awsImports = new Map<string, string>();
  const visitImports = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const from = node.moduleSpecifier.text;
      const named = node.importClause?.namedBindings;
      if (/^@aws-sdk\/credential-provider/.test(from) || from === '@aws-sdk/credential-providers') {
        report(node, `imports an SDK credential provider (${from})`);
      }
      if (/^@aws-sdk\/client-/.test(from) && named && ts.isNamedImports(named)) {
        for (const element of named.elements) {
          awsImports.set(element.name.text, from);
          if (from === STS_PACKAGE && !element.isTypeOnly && !ALLOWED_STS_IMPORTS.includes((element.propertyName ?? element.name).text)
            && !(element.propertyName === undefined && onlyInSignIn(element.name.text))) {
            report(element, `uses STS for more than AssumeRole (${(element.propertyName ?? element.name).text})`);
          }
        }
      }
    }
    ts.forEachChild(node, visitImports);
  };
  visitImports(source);

  // Everything a name is initialised with or assigned, anywhere in the file.
  const valuesOf = (name: string): ts.Expression[] => {
    const found: ts.Expression[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) found.push(node.initializer);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) && node.left.text === name) found.push(node.right);
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  };

  /** The `credentials` expressions that reach a constructor argument, following names and spreads. */
  const credentialsOf = (expression: ts.Expression, depth = 0): ts.Expression[] => {
    if (depth > 4) return [];
    if (ts.isIdentifier(expression)) return valuesOf(expression.text).flatMap((value) => credentialsOf(value, depth + 1));
    if (ts.isAsExpression(expression) || ts.isParenthesizedExpression(expression)) return credentialsOf(expression.expression, depth);
    if (!ts.isObjectLiteralExpression(expression)) return [];
    return expression.properties.flatMap((property): ts.Expression[] => {
      if (ts.isPropertyAssignment(property) && property.name.getText(source) === 'credentials') return [property.initializer];
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'credentials') return [property.name];
      if (ts.isSpreadAssignment(property)) return credentialsOf(property.expression, depth + 1);
      return [];
    });
  };

  /**
   * Whether a credentials expression draws on process.env, following the
   * names it refers to. The result of a call is a new value and is not
   * followed: credentials returned by `sts.send(new AssumeRoleCommand(...))`
   * are the assumed role's, even though that STS client was itself built on
   * the platform keys -- which is exactly the allowed derivation.
   */
  const readsEnvironment = (expression: ts.Expression, depth = 0): boolean => {
    if (depth > 6) return false;
    let found = false;
    const visit = (node: ts.Node) => {
      if (found) return;
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) return;
      if (ts.isPropertyAccessExpression(node) && /^process\s*\.\s*env$/.test(node.expression.getText(source))) {
        found = true;
        return;
      }
      // A bare name, not the member of another object (creds.AccessKeyId) or a property key.
      const isReference = ts.isIdentifier(node)
        && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
        && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node);
      if (isReference) {
        found = valuesOf((node as ts.Identifier).text).some((value) => readsEnvironment(value, depth + 1));
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(expression);
    return found;
  };

  /** Whether every value is `sessionOf(await <client>.send(new AssumeRoleCommand(...)))`: an assumed role's session. */
  const isAssumedSession = (expression: ts.Expression): boolean => {
    const values = ts.isIdentifier(expression) ? valuesOf(expression.text) : [];
    return values.length > 0 && values.every((value) => {
      const sent = ts.isCallExpression(value) && value.expression.getText(source) === 'sessionOf' ? value.arguments[0] : undefined;
      const call = sent && ts.isAwaitExpression(sent) ? sent.expression : undefined;
      const command = call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'send' ? call.arguments[0] : undefined;
      return command !== undefined && ts.isNewExpression(command) && command.expression.getText(source) === 'AssumeRoleCommand';
    });
  };

  let customerClients = 0;
  let stsClients = 0;
  let signInStsClients = 0;
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && /Client$/.test(node.expression.text) && awsImports.has(node.expression.text)) {
      const client = node.expression.text;
      if (awsImports.get(client) === STS_PACKAGE) {
        if (inSignIn(node)) signInStsClients++;
        else stsClients++;
        // The platform identity comes from the default chain: no credentials
        // object of any kind, from the environment or anywhere else.
        const argument = node.arguments?.[0];
        const given = argument ? credentialsOf(argument) : [];
        if (given.length > 0 && !(inSignIn(node) && given.every(isAssumedSession))) {
          report(node, `${client} is constructed with explicit credentials (the platform identity must come from the default credential chain)`);
        }
      } else {
        customerClients++;
        const argument = node.arguments?.[0];
        const credentials = argument ? credentialsOf(argument) : [];
        if (credentials.length === 0) report(node, `${client} is constructed without explicit credentials (ambient default chain)`);
        else if (credentials.some((value) => readsEnvironment(value))) report(node, `${client} is constructed with credentials read from the environment (platform keys)`);
      }
    }
    // process.env.AWS_ACCESS_KEY_ID and friends: not even an STS client may read them.
    if (ts.isPropertyAccessExpression(node) && PLATFORM_KEY_VARIABLES.includes(node.name.text) && /^process\s*\.\s*env$/.test(node.expression.getText(source))) {
      const presenceCheckOnly = PRESENCE_CHECK_ONLY.some((allowed) => file.split(path.sep).join('/').endsWith(allowed));
      if (!presenceCheckOnly) report(node, `${node.name.text} is read outside a startup presence check`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return { violations, customerClients, stsClients, signInStsClients };
}

const problems = (text: string, file = 'sample.ts') => analyze(file, text).violations.map((v) => v.problem);

describe('the checker catches each way the boundary can be crossed', () => {
  const IMPORTS = `
    import { EC2Client } from '@aws-sdk/client-ec2';
    import { S3Client } from '@aws-sdk/client-s3';
    import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
  `;

  it('a client with no credentials (the default chain)', () => {
    expect(problems(`${IMPORTS} const c = new EC2Client({ region: 'us-east-1' });`)).toEqual([
      'EC2Client is constructed without explicit credentials (ambient default chain)',
    ]);
    expect(problems(`${IMPORTS} const c = new S3Client();`)).toEqual([
      'S3Client is constructed without explicit credentials (ambient default chain)',
    ]);
    expect(problems(`${IMPORTS} const config = { region: 'us-east-1' }; const c = new EC2Client(config);`)).toEqual([
      'EC2Client is constructed without explicit credentials (ambient default chain)',
    ]);
  });

  it('a client on the platform keys, written inline, through a config object, a spread, or a named value', () => {
    const inline = `new EC2Client({ region, credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID!, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY! } })`;
    const viaConfig = `const config = { region, credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID!, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY! } }; new EC2Client(config)`;
    const viaSpread = `const config = { region, credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID!, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY! } }; new EC2Client({ ...config, region: 'us-east-1' })`;
    const viaName = `const keys = { accessKeyId: process.env.AWS_ACCESS_KEY_ID!, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY! }; new EC2Client({ region, credentials: keys })`;
    for (const sample of [inline, viaConfig, viaSpread, viaName]) {
      const found = problems(`${IMPORTS} const region = 'us-east-1'; ${sample};`);
      expect(found).toContain('EC2Client is constructed with credentials read from the environment (platform keys)');
      expect(found).toContain('AWS_ACCESS_KEY_ID is read outside a startup presence check');
    }
  });

  it('an STS client given explicit credentials: the old env-key pattern, or any other credentials object', () => {
    const envKeys = `new STSClient({ region, credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID!, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY! } })`;
    expect(problems(`${IMPORTS} const region = 'us-east-1'; ${envKeys};`)).toEqual([
      'STSClient is constructed with explicit credentials (the platform identity must come from the default credential chain)',
      'AWS_ACCESS_KEY_ID is read outside a startup presence check',
      'AWS_SECRET_ACCESS_KEY is read outside a startup presence check',
    ]);
    const viaConfig = `const keys = { accessKeyId: 'x', secretAccessKey: 'y' }; const config = { region: 'us-east-1', credentials: keys }; new STSClient({ ...config });`;
    expect(problems(`${IMPORTS} ${viaConfig}`)).toEqual([
      'STSClient is constructed with explicit credentials (the platform identity must come from the default credential chain)',
    ]);
  });

  it('the platform keys read anywhere but a presence check, STS used for more than AssumeRole, and SDK credential providers', () => {
    expect(problems(`const k = process.env.AWS_SECRET_ACCESS_KEY;`)).toEqual(['AWS_SECRET_ACCESS_KEY is read outside a startup presence check']);
    expect(problems(`import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';`)).toEqual([
      'uses STS for more than AssumeRole (GetCallerIdentityCommand)',
    ]);
    expect(problems(`import { fromNodeProviderChain } from '@aws-sdk/credential-providers';`)).toEqual([
      'imports an SDK credential provider (@aws-sdk/credential-providers)',
    ]);
  });

  it('and accepts the two allowed patterns', () => {
    const allowed = `${IMPORTS}
      async function clientsFor(roleArn: string, externalId: string, region: string) {
        const sts = new STSClient({ region });
        const assumed = await sts.send(new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: 's', ExternalId: externalId }));
        let tempCredentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string };
        tempCredentials = { accessKeyId: assumed.Credentials!.AccessKeyId!, secretAccessKey: assumed.Credentials!.SecretAccessKey!, sessionToken: assumed.Credentials!.SessionToken! };
        const config = { region, credentials: tempCredentials };
        return { ec2: new EC2Client(config), s3: new S3Client({ ...config, region: 'us-east-1' }), regional: (r: string) => new EC2Client({ region: r, credentials: tempCredentials }) };
      }`;
    const result = analyze('sample.ts', allowed);
    expect(result.violations).toEqual([]);
    expect([result.customerClients, result.stsClients]).toEqual([3, 1]);
  });

  describe('the exception for the remediation sign-in is that function, in that file, on an assumed session (K-1)', () => {
    const CREDENTIALS = 'STSClient is constructed with explicit credentials (the platform identity must come from the default credential chain)';
    const IDENTITY = 'uses STS for more than AssumeRole (GetCallerIdentityCommand)';
    const code = (name: string, session = `sessionOf(await new STSClient({ region: 'r' }).send(new AssumeRoleCommand(input)))`) => `
      import { STSClient, AssumeRoleCommand, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
      export async function ${name}(input: any) {
        const session = ${session};
        return new STSClient({ region: 'r', credentials: session }).send(new GetCallerIdentityCommand({}));
      }`;

    it('accepted there', () => {
      const result = analyze(REMEDIATION_SIGN_IN.file, code(REMEDIATION_SIGN_IN.name));
      expect(result.violations).toEqual([]);
      expect([result.stsClients, result.signInStsClients]).toEqual([0, 2]);
    });
    it('refused in another file, and in another function of the same file', () => {
      expect(problems(code(REMEDIATION_SIGN_IN.name), 'services/other.ts')).toEqual([IDENTITY, CREDENTIALS]);
      expect(problems(code(REMEDIATION_SIGN_IN.name), 'other/services/platform-sts.ts')).toEqual([IDENTITY, CREDENTIALS]);
      expect(problems(code('assumeRoleAsPlatform'), REMEDIATION_SIGN_IN.file)).toEqual([IDENTITY, CREDENTIALS]);
      expect(problems(`${code(REMEDIATION_SIGN_IN.name)} export const who = () => new GetCallerIdentityCommand({});`, REMEDIATION_SIGN_IN.file)).toEqual([IDENTITY]);
    });
    it('refused there on any credentials but an assumed session, or for another STS command', () => {
      for (const session of [`{ accessKeyId: 'x', secretAccessKey: 'y' }`, 'input.session', 'sessionOf(input)', 'sessionOf(await other(new AssumeRoleCommand(input)))']) {
        expect([session, problems(code(REMEDIATION_SIGN_IN.name, session), REMEDIATION_SIGN_IN.file)]).toEqual([session, [CREDENTIALS]]);
      }
      expect(problems(code(REMEDIATION_SIGN_IN.name, '{ accessKeyId: process.env.AWS_ACCESS_KEY_ID }'), REMEDIATION_SIGN_IN.file)).toEqual(['AWS_ACCESS_KEY_ID is read outside a startup presence check', CREDENTIALS]);
      expect(problems(code(REMEDIATION_SIGN_IN.name).replace(/GetCallerIdentityCommand/g, 'GetSessionTokenCommand'), REMEDIATION_SIGN_IN.file)).toEqual(['uses STS for more than AssumeRole (GetSessionTokenCommand)']);
    });
  });
});

describe('backend source', () => {
  const files = sourceFiles(SOURCE_ROOT);
  const analyses = files.map((file) => analyze(path.relative(SOURCE_ROOT, file), fs.readFileSync(file, 'utf8')));

  it('constructs no AWS client outside the boundary', () => {
    expect(analyses.flatMap((a) => a.violations)).toEqual([]);
  });

  it('was actually examined: it does build customer clients and STS clients', () => {
    // Not a count to maintain -- only proof that the walk above found the
    // real constructions rather than nothing.
    expect(analyses.reduce((n, a) => n + a.customerClients, 0)).toBeGreaterThan(0);
    expect(analyses.reduce((n, a) => n + a.stsClients, 0)).toBeGreaterThan(0);
  });

  it('builds the platform STS client in one place only: assumeRoleAsPlatform, a new client per call', () => {
    const stsModules = files
      .map((file, i) => ({ file: path.relative(SOURCE_ROOT, file).split(path.sep).join('/'), sts: analyses[i].stsClients }))
      .filter(({ sts }) => sts > 0);
    expect(stsModules).toEqual([{ file: 'services/platform-sts.ts', sts: 1 }]);
  });

  it('the remediation sign-in builds three STS clients, and its one caller passes the workspace check and the stored role (K-1)', () => {
    expect(analyses.reduce((n, a) => n + a.signInStsClients, 0)).toBe(3);
    const callers = files
      .map((file) => ({ file: path.relative(SOURCE_ROOT, file).split(path.sep).join('/'), text: fs.readFileSync(file, 'utf8') }))
      .filter(({ file, text }) => file !== REMEDIATION_SIGN_IN.file && text.includes(REMEDIATION_SIGN_IN.name));
    expect(callers.map(({ file }) => file)).toEqual(['services/remediation-access/service.ts']);
    expect(callers[0].text.match(/\bassumeRemediationRole\(/g)).toHaveLength(1);
    expect(callers[0].text).toMatch(/assumeRemediationRole\(request, \{\s*assertWorkspaceActive: [^\n]*activeWorkspaceGuard\(db, organizationId\)[^\n]*\n\s*storedRole: [^\n]*storedRoleOf\(db, organizationId, sourceIdentity\)/);
  });

  it('every caller that assumes a customer role passes the real workspace check (soft-delete PR 1)', () => {
    const callers = files
      .map((file) => ({ file: path.relative(SOURCE_ROOT, file).split(path.sep).join('/'), text: fs.readFileSync(file, 'utf8') }))
      .filter(({ file }) => file !== 'services/platform-sts.ts')
      .map(({ file, text }) => ({
        file,
        calls: (text.match(/(?<!function )\b(assumeRoleAsPlatform|checkConnectRole)\(/g) ?? []).length,
        // A guard on the calling workspace, or (connect-role-check.ts) the one its own caller passed.
        guards: (text.match(/assertWorkspaceActive: (activeWorkspaceGuard\((this\.pool|dbPool|pool), (organizationId|orgId)\)|params\.assertWorkspaceActive)/g) ?? []).length,
      }))
      .filter(({ calls }) => calls > 0);
    expect(callers.map(({ file }) => file).sort()).toEqual([
      'routes/aws.routes.ts', 'services/aws-client-factory.service.ts', 'services/aws-cost.service.ts',
      'services/connect-role-check.ts', 'services/remediation.service.ts',
    ]);
    for (const { file, calls, guards } of callers) expect([file, guards]).toEqual([file, calls]);
  });

  it('the modules allowed to check that the platform keys are present build no AWS client', () => {
    for (const allowed of PRESENCE_CHECK_ONLY) {
      const analysis = analyze(allowed, fs.readFileSync(path.join(SOURCE_ROOT, allowed), 'utf8'));
      expect([allowed, analysis.customerClients + analysis.stsClients]).toEqual([allowed, 0]);
    }
  });
});
