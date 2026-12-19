/**
 * No backend or frontend code may import an SDK client or command for any action
 * DevControlDenyExtras denies (founder rulings on Q5, Dec 7, and G1, Dec 19). The customer role
 * explicitly denies them; DevControl must never come to depend on them.
 *
 * Every non-test TypeScript/JavaScript file under backend/src, app, components, lib,
 * hooks and types is parsed with the TypeScript compiler (comments and strings do not
 * count). A file fails when it:
 *   1. imports, requires, dynamically imports or re-exports a module whose name is a
 *      service that exists here only for denied actions (MWAA Serverless /
 *      airflow-serverless, Claude Platform on AWS / aws-external-anthropic, DevOps
 *      Agent / aidevops, AWS WAF security analytics / apex, ARC Region switch /
 *      arc-region-switch), whatever the package's exact name;
 *   2. names a command or paginator of a denied action anywhere (import specifier,
 *      alias source, namespace member, re-export);
 *   3. imports a Bedrock or Access Analyzer SDK module and names a denied action's
 *      method (aggregated clients such as `new Bedrock().getRetrievalInstruction()`).
 *
 * DevControl's own model client (@anthropic-ai/sdk, DevControl's API key, never the
 * customer role) is not one of these and stays allowed (Q5 §3.4).
 *
 * Names are compared through the one IAM action-name normalization
 * (helpers/iam-action-name.ts; founder ruling Q5, PR-1b part 1 fix round): the rule table
 * against the policy, and rules 2 and 3 against identifiers, whatever their case.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { groupByActionName, normalizeActionName } from './helpers/iam-action-name';

const REPO = path.join(__dirname, '..', '..', '..');
const ROOTS = ['backend/src', 'app', 'components', 'lib', 'hooks', 'types'];
const DENY_EXTRAS_FILE = path.join(REPO, 'lib', 'aws', 'customer-role-deny-extras-policy.json');

/** Rule 1: module names for services DevControl has no business calling at all. */
const DENIED_SERVICE_MODULES: Array<{ pattern: RegExp; actions: string[] }> = [
  { pattern: /(mwaa-?serverless|airflow-?serverless)/i, actions: ['airflow-serverless:GetWorkflow'] },
  { pattern: /(external-?anthropic|claude-?platform|anthropic-?aws|aws-?anthropic)/i, actions: ['aws-external-anthropic:GetAgent', 'aws-external-anthropic:GetSkill'] },
  { pattern: /(devops-?agent|aidevops)/i, actions: ['aidevops:DescribeSupportLevel'] },
  // "apex" only as a whole word: charting packages such as react-apexcharts are not this service.
  { pattern: /(^|[^a-z0-9])apex($|[^a-z0-9])/i, actions: ['apex:GetStatistics', 'apex:GetStatisticsTimeSeries', 'apex:Search'] },
  { pattern: /arc-?region-?switch/i, actions: ['arc-region-switch:GetResourcePolicy'] },
];

/** Rules 2 and 3: each denied operation's SDK names, from any module. */
const DENIED_OPERATIONS: Array<{ action: string; operation: string }> = [
  { action: 'airflow-serverless:GetWorkflow', operation: 'GetWorkflow' },
  { action: 'aws-external-anthropic:GetAgent', operation: 'GetAgent' },
  { action: 'aws-external-anthropic:GetSkill', operation: 'GetSkill' },
  { action: 'bedrock:ExportAutomatedReasoningPolicyVersion', operation: 'ExportAutomatedReasoningPolicyVersion' },
  { action: 'bedrock:GetAutomatedReasoningPolicyAnnotations', operation: 'GetAutomatedReasoningPolicyAnnotations' },
  { action: 'bedrock:GetRetrievalInstruction', operation: 'GetRetrievalInstruction' },
  { action: 'access-analyzer:CheckAccessNotGranted', operation: 'CheckAccessNotGranted' },
  { action: 'access-analyzer:CheckNoNewAccess', operation: 'CheckNoNewAccess' },
  { action: 'access-analyzer:CheckNoPublicAccess', operation: 'CheckNoPublicAccess' },
  { action: 'aidevops:DescribeSupportLevel', operation: 'DescribeSupportLevel' },
  { action: 'apex:GetStatistics', operation: 'GetStatistics' },
  { action: 'apex:GetStatisticsTimeSeries', operation: 'GetStatisticsTimeSeries' },
  { action: 'apex:Search', operation: 'Search' },
  { action: 'arc-region-switch:GetResourcePolicy', operation: 'GetResourcePolicy' },
];
/**
 * These are also commands of services DevControl uses or may use (Glue GetWorkflow, Bedrock
 * Agents GetAgent, Resource Explorer Search, GetResourcePolicy in many services), so rules 2
 * and 3 cover only the unambiguous names; rule 1 covers these through their services.
 */
const AMBIGUOUS = new Set(['GetWorkflow', 'GetAgent', 'GetSkill', 'GetStatistics', 'Search', 'GetResourcePolicy'].map(normalizeActionName));
const isAmbiguous = (operation: string) => AMBIGUOUS.has(normalizeActionName(operation));
/** Rule 2's identifiers and rule 3's methods, normalized: a file's identifiers are normalized before lookup. */
const deniedIdentifiers = () => DENIED_OPERATIONS.filter((o) => !isAmbiguous(o.operation))
  .flatMap((o) => [`${o.operation}Command`, `paginate${o.operation}`]).map(normalizeActionName);
const deniedMethods = () => DENIED_OPERATIONS.filter((o) => !isAmbiguous(o.operation))
  .map((o) => o.operation[0].toLowerCase() + o.operation.slice(1)).map(normalizeActionName);
/** Rule 3 applies to files importing one of these SDK modules. */
const AGGREGATE_MODULE = /^@aws-sdk\/client-(bedrock[a-z0-9-]*|accessanalyzer|access-analyzer)$/;

/** Every module a file names: import/export from, import(), require(), import x = require(). */
function moduleNames(file: ts.SourceFile): Array<{ name: string; node: ts.Node }> {
  const found: Array<{ name: string; node: ts.Node }> = [];
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      found.push({ name: node.moduleSpecifier.text, node });
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      found.push({ name: node.arguments[0].text, node });
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteralLike(node.expression)) {
      found.push({ name: node.expression.text, node });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The guard's verdict on one file: one message per violation. */
function violations(label: string, source: string): string[] {
  const kind = /\.tsx$/.test(label) ? ts.ScriptKind.TSX : /\.jsx?$|\.mjs$|\.cjs$/.test(label) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const file = ts.createSourceFile(label, source, ts.ScriptTarget.Latest, true, kind);
  const at = (node: ts.Node) => `${label}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`;
  const out: string[] = [];
  const modules = moduleNames(file);
  for (const { name, node } of modules) {
    for (const rule of DENIED_SERVICE_MODULES) {
      if (rule.pattern.test(name)) out.push(`${at(node)}: imports ${name}, a client for ${rule.actions.join(', ')} (denied by DevControlDenyExtras)`);
    }
  }
  const identifiers = new Set(deniedIdentifiers());
  const methods = new Set(deniedMethods());
  const aggregate = modules.some(({ name }) => AGGREGATE_MODULE.test(name));
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      const name = normalizeActionName(node.text);
      if (identifiers.has(name)) out.push(`${at(node)}: names ${node.text}, a command for an action DevControlDenyExtras denies`);
      else if (aggregate && methods.has(name)) out.push(`${at(node)}: calls ${node.text} on a Bedrock / Access Analyzer client; DevControlDenyExtras denies it`);
    } else if (ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node
      && (identifiers.has(normalizeActionName(node.text)) || (aggregate && methods.has(normalizeActionName(node.text))))) {
      out.push(`${at(node)}: names ${node.text} by element access; DevControlDenyExtras denies it`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', '__tests__', '__fixtures__', 'fixtures', '.next', 'dist', 'coverage'].includes(entry.name)) walk(full);
      } else if (/\.(tsx?|jsx?|mjs|cjs)$/.test(entry.name) && !/\.(test|spec)\.[jt]sx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  for (const root of ROOTS) walk(path.join(REPO, root));
  return out.sort();
}

describe('no code imports an SDK client or command for an action DevControlDenyExtras denies', () => {
  it('the guard covers exactly the actions in DevControlDenyExtras, each by at least one rule', () => {
    const policy = JSON.parse(fs.readFileSync(DENY_EXTRAS_FILE, 'utf-8')) as { Statement: Array<{ Action: string[] }> };
    const denied = groupByActionName(policy.Statement.flatMap((s) => s.Action).map((a) => [a, null] as const), 'values');
    const table = groupByActionName(DENIED_OPERATIONS.map((o) => [o.action, null] as const), 'values');
    expect([denied.conflicts, denied.groups.size, table.groups.size]).toEqual([[], 14, 14]);
    expect([...table.groups.keys()].sort()).toEqual([...denied.groups.keys()].sort());
    for (const { action, operation } of DENIED_OPERATIONS) {
      expect(normalizeActionName(action).endsWith(`:${normalizeActionName(operation)}`)).toBe(true);
      const byModule = DENIED_SERVICE_MODULES.some((r) => r.actions.some((a) => normalizeActionName(a) === normalizeActionName(action)));
      const byName = !isAmbiguous(operation);
      expect({ action, covered: byModule || byName }).toEqual({ action, covered: true });
      // An ambiguous name must be covered by its service's module rule.
      if (!byName) expect({ action, byModule }).toEqual({ action, byModule: true });
    }
  });

  it('backend and frontend source: no violation', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(300);
    expect(files.some((f) => f.includes(`${path.sep}app${path.sep}`))).toBe(true);
    expect(files.some((f) => f.includes(`backend${path.sep}src${path.sep}services`))).toBe(true);
    const found = files.flatMap((f) => violations(path.relative(REPO, f), fs.readFileSync(f, 'utf-8')));
    expect(found).toEqual([]);
  });

  describe('self-checks: each form is caught, and DevControl\'s legitimate imports pass', () => {
    it.each([
      ['a Bedrock Automated Reasoning command', "import { BedrockClient, ExportAutomatedReasoningPolicyVersionCommand } from '@aws-sdk/client-bedrock';"],
      ['an aliased command', "import { GetAutomatedReasoningPolicyAnnotationsCommand as Notes } from '@aws-sdk/client-bedrock';"],
      ['a paginator', "import { paginateGetAutomatedReasoningPolicyAnnotations } from '@aws-sdk/client-bedrock';"],
      ['a retrieval-instruction command from Bedrock Agents', "import { GetRetrievalInstructionCommand } from '@aws-sdk/client-bedrock-agent';"],
      ['an Access Analyzer custom check', "import { AccessAnalyzerClient, CheckNoNewAccessCommand } from '@aws-sdk/client-accessanalyzer';"],
      ['a namespace member', "import * as aa from '@aws-sdk/client-accessanalyzer';\nnew aa.CheckAccessNotGrantedCommand({});"],
      ['a re-export', "export { CheckNoPublicAccessCommand } from '@aws-sdk/client-accessanalyzer';"],
      ['an aggregated client method', "import { Bedrock } from '@aws-sdk/client-bedrock';\nawait new Bedrock({}).exportAutomatedReasoningPolicyVersion({});"],
      ['an aggregated client method by element access', "import { AccessAnalyzer } from '@aws-sdk/client-accessanalyzer';\nawait new AccessAnalyzer({})['checkNoNewAccess']({});"],
      ['the MWAA Serverless client', "import { MWAAServerlessClient } from '@aws-sdk/client-mwaa-serverless';"],
      ['the MWAA Serverless client, required', "const sdk = require('@aws-sdk/client-mwaa-serverless');"],
      ['the MWAA Serverless client, dynamically imported', "const sdk = await import('@aws-sdk/client-mwaa-serverless');"],
      ['the DevOps Agent client', "import { DevOpsAgentClient } from '@aws-sdk/client-devops-agent';"],
      ['a Claude Platform on AWS client', "import { Client } from '@aws-sdk/client-external-anthropic';"],
      ['a describe-support-level command, any module', "import { DescribeSupportLevelCommand } from 'some-sdk';"],
      ['the AWS WAF security analytics (apex) client', "import { ApexClient, SearchCommand } from '@aws-sdk/client-apex';"],
      ['an apex time-series command, any module', "import { GetStatisticsTimeSeriesCommand } from 'some-sdk';"],
      ['the ARC Region switch client', "import { ARCRegionswitchClient, GetResourcePolicyCommand } from '@aws-sdk/client-arc-region-switch';"],
      ['import x = require()', "import mw = require('@aws-sdk/client-mwaa-serverless');"],
      ['a command spelled in another case', "import { CHECKNONEWACCESSCommand } from 'some-sdk';"],
      ['an aggregated client method spelled in another case', "import { Bedrock } from '@aws-sdk/client-bedrock';\nawait new Bedrock({}).ExportAutomatedReasoningPolicyVERSION({});"],
    ])('%s fails', (_label, source) => {
      expect(violations('probe.ts', source).length).toBeGreaterThan(0);
    });

    it.each([
      ['DevControl\'s own model client', "import Anthropic from '@anthropic-ai/sdk';\nnew Anthropic({ apiKey: 'x' });"],
      ['Access Analyzer policy validation (granted, free)', "import { AccessAnalyzerClient, ValidatePolicyCommand } from '@aws-sdk/client-accessanalyzer';"],
      ['Glue GetWorkflow (another service)', "import { GetWorkflowCommand } from '@aws-sdk/client-glue';"],
      ['Resource Explorer Search (another service, allowed by DevControlReadExtras)', "import { ResourceExplorer2Client, SearchCommand } from '@aws-sdk/client-resource-explorer-2';"],
      ['GetResourcePolicy of another service', "import { GetResourcePolicyCommand } from '@aws-sdk/client-secrets-manager';"],
      ['an apexcharts import', "import Chart from 'react-apexcharts';"],
      ['a comment and a string that mention a denied command', "// ExportAutomatedReasoningPolicyVersionCommand\nconst s = 'CheckNoNewAccessCommand';"],
      ['a same-named function in a file with no Bedrock or Access Analyzer import', 'function checkNoNewAccess() { return true; }'],
      ['the EC2 client', "import { EC2Client, DescribeInstancesCommand } from '@aws-sdk/client-ec2';"],
    ])('%s passes', (_label, source) => {
      expect(violations('probe.ts', source)).toEqual([]);
    });
  });
});
