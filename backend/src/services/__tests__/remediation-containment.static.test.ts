/**
 * Remediation containment (PR-0), static inventory.
 *
 * Reads the source, not the running service, so it fails as soon as a change
 * adds an AWS write or a way to reach one that this inventory does not list:
 *
 *   1. Every AWS SDK command constructed anywhere in backend/src whose verb is
 *      not on an explicit READ-verb list (READ_VERBS below) counts as a write,
 *      and every write is one of those pinned below: eight in
 *      remediation.service.ts, two in the approval path's one executor file
 *      (services/remediation-execution/aws-writes.ts, Auto-Remediation PR-2),
 *      and the reviewed non-customer exception, platform STS AssumeRole.
 *      None starts an instance (Q5). Unknown verbs are writes, so a new command
 *      anywhere (PurgeQueue, SuspendProcesses, ...) fails until it is reviewed
 *      and listed here.
 *   2. In remediation.service.ts, every one of those writes is constructed as
 *      the command argument of this.sendWrite(...) -- the one chokepoint that
 *      re-runs the execution gate (kill-switch first) and the per-action write
 *      allow-list. The only direct client.send calls are Describe* reads and
 *      the single send inside sendWrite.
 *   3. getAWSCredentials() runs the execution gate before it reads the
 *      account or calls STS, and it is the only STS caller in the service.
 *   4. The entry points into the service's write paths are exactly the two
 *      HTTP routers below; no job, worker, AI tool or other module constructs
 *      RemediationService or calls its write methods, or references the
 *      module in any other form (namespace import, require, dynamic import,
 *      re-export). The frontend has no AWS SDK.
 *   5. The allow-lists themselves: only stop_instance is allowed, and only
 *      CreateSnapshot + StopInstances may be sent for it. There is no rollback.
 *   6. The executor file: each write sent once by a client that makes one
 *      attempt, with none of the options that force or skip a shutdown.
 *
 * The runtime behaviour of each gate is tested in
 * remediation-containment.gates.test.ts and
 * routes/__tests__/remediation-containment.routes.test.ts.
 */
import fs from 'fs';
import path from 'path';
import {
  ALLOWED_ACTIONS,
  ALLOWED_WRITE_COMMANDS,
} from '../remediation.service';

const BACKEND_SRC = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(BACKEND_SRC, '../..');
const SERVICE_FILE = path.join(BACKEND_SRC, 'services/remediation.service.ts');

/** Source files (not tests) under `dir`, recursively. */
function sourceFiles(dir: string, extensions = ['.ts']): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === '__mocks__' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full, extensions));
    else if (extensions.some((ext) => entry.name.endsWith(ext)) && !/\.(test|spec)\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const rel = (file: string) => path.relative(BACKEND_SRC, file);

/**
 * The verbs that only read (review S-1, founder ruling 2026-12-02). A command
 * is a read only if its name starts with one of these as a whole word (the
 * next character is an upper-case letter, or the name ends there):
 * DescribeInstances, ListBuckets, GetCostAndUsage, HeadObject,
 * LookupEvents, SearchResources, SelectObjectContent, Scan, Query,
 * BatchGetItem. Every other command -- whatever its verb, known or new --
 * is treated as a write. Add a verb here only after checking that no AWS
 * command starting with it changes state.
 */
const READ_VERBS = ['Describe', 'List', 'Get', 'Head', 'Lookup', 'Search', 'Select', 'Scan', 'Query', 'BatchGet'] as const;
const READ_VERB = new RegExp(`^(${READ_VERBS.join('|')})(?=[A-Z]|$)`);

/** `name` is the command's name without the `Command` suffix. */
function isWriteCommand(name: string): boolean {
  return !READ_VERB.test(name);
}

const COMMAND_CONSTRUCTION = /new\s+([A-Z][A-Za-z0-9]*)Command\s*\(/g;

function writeConstructions(file: string): Array<{ name: string; index: number }> {
  const text = fs.readFileSync(file, 'utf8');
  const found: Array<{ name: string; index: number }> = [];
  for (const match of text.matchAll(COMMAND_CONSTRUCTION)) {
    if (isWriteCommand(match[1])) found.push({ name: `${match[1]}Command`, index: match.index ?? 0 });
  }
  return found;
}

/**
 * Non-read commands outside remediation.service.ts that were reviewed and are
 * not changes to a customer's resources. Pinned exactly, so the list cannot
 * grow silently.
 */
const REVIEWED_NON_CUSTOMER_WRITES = [
  // Platform credential vending (STS): returns temporary credentials, changes no resource. The read
  // role, then the two steps of the remediation role.
  'services/platform-sts.ts: AssumeRoleCommand',
  'services/platform-sts.ts: AssumeRoleCommand',
  'services/platform-sts.ts: AssumeRoleCommand',
];

/** The approval path's two writes (Auto-Remediation PR-2): the only other customer writes, in this one file. */
const EXECUTOR = 'services/remediation-execution/aws-writes.ts';
const EXECUTOR_WRITES = [`${EXECUTOR}: CreateSnapshotCommand`, `${EXECUTOR}: StopInstancesCommand`];

/** The eight write constructions that exist today, all in remediation.service.ts (stage-a.md §2.4). */
const PINNED_WRITES = [
  'CreateSnapshotCommand', // stop_instance pre-stop root snapshot
  'CreateSnapshotCommand', // delete_unattached_volume safety snapshot (action refused)
  'DeleteSnapshotCommand', // delete_snapshot (action refused)
  'DeleteVolumeCommand', // delete_unattached_volume (action refused)
  'ModifyDBInstanceCommand', // downgrade_rds_instance (action refused)
  'PutBucketLifecycleConfigurationCommand', // enable_s3_lifecycle (action refused)
  'ReleaseAddressCommand', // delete_unused_elasticip (action refused)
  'StopInstancesCommand', // stop_instance
].sort();

describe('1. every mutating AWS command in backend/src is pinned', () => {
  const files = sourceFiles(BACKEND_SRC);

  it('scans a plausible number of source files (the walk itself works)', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(SERVICE_FILE);
  });

  it('the classifier: only the listed read verbs are reads; every other verb, known or new, is a write', () => {
    for (const read of ['DescribeInstances', 'ListBuckets', 'GetCostAndUsage', 'HeadObject', 'LookupEvents', 'SearchResources', 'SelectObjectContent', 'Scan', 'Query', 'BatchGetItem']) {
      expect([read, isWriteCommand(read)]).toEqual([read, false]);
    }
    // The review's probe verbs (SQS PurgeQueue, Auto Scaling SuspendProcesses) and others the old deny-list missed.
    for (const write of ['PurgeQueue', 'SuspendProcesses', 'ResumeProcesses', 'PauseCluster', 'ExportImage', 'Subscribe', 'ShareDirectory',
      'TransferDomain', 'IncreaseReplicationFactor', 'RetireGrant', 'EnterStandby', 'CloseAccount', 'ConfirmSubscription', 'BatchWriteItem',
      'AssumeRole', 'StopInstances', 'Getaway', 'Listen', 'Describes', 'Scanner', 'X']) {
      expect([write, isWriteCommand(write)]).toEqual([write, true]);
    }
  });

  it('no file but remediation.service.ts and the executor constructs a write command (except the reviewed platform STS calls)', () => {
    const elsewhere = files
      .filter((file) => file !== SERVICE_FILE)
      .flatMap((file) => writeConstructions(file).map(({ name }) => `${rel(file)}: ${name}`));
    expect(elsewhere.sort()).toEqual([...REVIEWED_NON_CUSTOMER_WRITES, ...EXECUTOR_WRITES].sort());
  });

  it('nothing in backend/src names an EC2 start, terminate, reboot or modify command, or deletes a snapshot outside the refused legacy action', () => {
    const naming = files.flatMap((file) => Array.from(
      fs.readFileSync(file, 'utf8').matchAll(/\b(StartInstances|TerminateInstances|RebootInstances|ModifyInstanceAttribute|RunInstances|DeleteSnapshot)Command\b/g)
    ).map(([name]) => `${rel(file)}: ${name}`));
    expect([...new Set(naming)]).toEqual(['services/remediation.service.ts: DeleteSnapshotCommand']);
  });

  it('remediation.service.ts constructs exactly the pinned writes', () => {
    expect(writeConstructions(SERVICE_FILE).map(({ name }) => name).sort()).toEqual(PINNED_WRITES);
  });

  it('no aggregated AWS service client, aws-sdk v2 or AWS CLI subprocess can send writes another way', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      // v3 aggregated clients (new EC2(), new S3(), ...) expose write methods directly.
      if (/new\s+(EC2|S3|RDS|IAM|Lambda|ECS|EKS|SSM|AutoScaling|CloudFormation|STS|DynamoDB|ElasticLoadBalancingV2|CloudWatch)\s*\(/.test(text)) offenders.push(`${rel(file)}: aggregated client`);
      if (/from\s+['"]aws-sdk['"]|require\(\s*['"]aws-sdk['"]\s*\)/.test(text)) offenders.push(`${rel(file)}: aws-sdk v2`);
      if (/(exec|execFile|spawn|execSync|spawnSync)\s*\([^)]*['"`]aws\s/.test(text)) offenders.push(`${rel(file)}: aws CLI`);
    }
    expect(offenders).toEqual([]);
  });
});

describe('2. in remediation.service.ts every write goes through sendWrite()', () => {
  const text = fs.readFileSync(SERVICE_FILE, 'utf8');

  it('each write command is constructed as an argument of this.sendWrite(...)', () => {
    const outside = writeConstructions(SERVICE_FILE).filter(({ index }) => {
      // The text between the nearest preceding statement boundary and the construction.
      const before = text.slice(Math.max(0, index - 400), index);
      const statement = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf('{\n')) + 1);
      return !/this\.sendWrite\(/.test(statement);
    });
    expect(outside.map(({ name, index }) => `${name} at offset ${index}`)).toEqual([]);
  });

  it('the only direct .send( calls are Describe* reads and the one inside sendWrite()', () => {
    const sends = Array.from(text.matchAll(/\.send\(([^)]*)/g)).map((match) => match[1].trim());
    const reads = sends.filter((arg) => /^new Describe[A-Za-z]*Command/.test(arg));
    const chokepoint = sends.filter((arg) => arg === 'command');
    expect(chokepoint).toHaveLength(1);
    expect(sends.length).toBe(reads.length + chokepoint.length);
  });

  it('sendWrite() runs the execution gate before its allow-list check and before sending', () => {
    const body = text.slice(text.indexOf('private async sendWrite('), text.indexOf('private async sendWrite(') + 1500);
    const gate = body.indexOf('this.assertExecutionGate(guard.workflow, guard.operation)');
    const allow = body.indexOf('ALLOWED_WRITE_COMMANDS');
    const send = body.indexOf('client.send(command)');
    expect(gate).toBeGreaterThan(-1);
    expect(allow).toBeGreaterThan(gate);
    expect(send).toBeGreaterThan(allow);
    // The list is the workflow's own action's, for this operation (equivalent today, when only
    // stop_instance passes the gate; it matters as soon as a second action is allowed).
    expect(body).toContain('ALLOWED_WRITE_COMMANDS[guard.workflow.action_type]?.[guard.operation]');
  });

  it('the execution gate checks the kill-switch first', () => {
    const start = text.indexOf('private assertExecutionGate(');
    const body = text.slice(start, text.indexOf('\n  }\n', start));
    const firstCall = body.split('\n').map((line) => line.trim()).find((line) => line.startsWith('this.') || line.startsWith('assert'));
    expect(firstCall).toBe('this.assertAutomatedRemediationEnabled(workflow, operation);');
    for (const check of ['assertSelfProtectionConfigured()', 'assertNotDevControlInfrastructureByIdentifiers(', 'assertActionAvailable(', 'assertTargetBound(', 'assertCurrentGeneration(']) {
      expect(body).toContain(check);
    }
  });

  // Founder ruling 2026-12-01: never execute with the read/connection role.
  it('the execution gate ends with the dedicated-execution-role check', () => {
    const start = text.indexOf('private assertExecutionGate(');
    const body = text.slice(start, text.indexOf('\n  }\n', start));
    const lastLine = body.split('\n').map((line) => line.trim()).filter(Boolean).pop();
    expect(lastLine).toBe('if (this.hasDedicatedExecutionRole(workflow) !== true) throw new Error(EXECUTION_ROLE_MISSING_MESSAGE);');
  });

  it('no organization has an execution role until PR-1: hasDedicatedExecutionRole() is `return false;`', () => {
    const matches = Array.from(text.matchAll(/private hasDedicatedExecutionRole\(/g));
    expect(matches).toHaveLength(1);
    const start = text.indexOf('{', matches[0].index);
    const body = text.slice(start + 1, text.indexOf('\n  }\n', start)).trim();
    expect(body).toBe('return false;');
  });
});

describe('3. credentials are fetched only behind the execution gate', () => {
  const text = fs.readFileSync(SERVICE_FILE, 'utf8');

  it('assumeRoleAsPlatform is called once, in getAWSCredentials, after the gate and before nothing else', () => {
    const calls = Array.from(text.matchAll(/assumeRoleAsPlatform\(/g));
    expect(calls).toHaveLength(1);
    const start = text.indexOf('private async getAWSCredentials(');
    const body = text.slice(start, text.indexOf('assumeRoleAsPlatform(', start));
    const gate = body.indexOf('this.assertExecutionGate(workflow, operation);');
    const account = body.indexOf('resolveAccount(');
    expect(gate).toBeGreaterThan(-1);
    expect(account).toBeGreaterThan(gate);
  });

  it('execute() fetches credentials only through getAWSCredentials, after its own gate', () => {
    for (const method of ['async execute(']) {
      const start = text.indexOf(method);
      const end = text.indexOf('\n  }\n', start);
      const body = text.slice(start, end);
      const gate = body.indexOf('this.assertExecutionGate(workflow,');
      const creds = body.indexOf('this.getAWSCredentials(');
      expect(gate).toBeGreaterThan(-1);
      expect(creds).toBeGreaterThan(gate);
    }
  });
});

describe('4. the entry points are the two HTTP routers', () => {
  const files = sourceFiles(BACKEND_SRC);

  it('only remediation.routes.ts and cost-recommendations.controller.ts construct RemediationService', () => {
    const constructing = files.filter((file) => /new\s+RemediationService\s*\(/.test(fs.readFileSync(file, 'utf8'))).map(rel).sort();
    expect(constructing).toEqual(['controllers/cost-recommendations.controller.ts', 'routes/remediation.routes.ts']);
  });

  it('no job, worker, AI or other service module imports RemediationService', () => {
    const importing = files
      .filter((file) => /import\s*\{[^}]*\bRemediationService\b[^}]*\}\s*from\s*['"][^'"]*remediation\.service['"]/.test(fs.readFileSync(file, 'utf8')))
      .map(rel)
      .sort();
    expect(importing).toEqual(['controllers/cost-recommendations.controller.ts', 'routes/remediation.routes.ts']);
  });

  // Review N-1: any form of reference to the module -- `from` (named, namespace, default,
  // re-export), side-effect import, require() and dynamic import() -- not only named imports.
  it('only the two routers and three helpers reference remediation.service, and the helpers only by named import without RemediationService', () => {
    const MODULE_REFERENCE = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"`][^'"`]*\/remediation\.service(?:\.[cm]?[jt]s)?['"`]/g;
    const NAMED_IMPORT = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"][^'"]*\/remediation\.service(?:\.[cm]?[jt]s)?['"]/g;
    const HELPERS = ['services/remediation-log.ts', 'services/remediation-public-message.ts', 'services/services-intelligence.service.ts'];
    const referencing = files.filter((file) => file !== SERVICE_FILE && Array.from(fs.readFileSync(file, 'utf8').matchAll(MODULE_REFERENCE)).length > 0).map(rel).sort();
    expect(referencing).toEqual(['controllers/cost-recommendations.controller.ts', 'routes/remediation.routes.ts', ...HELPERS].sort());
    for (const helper of HELPERS) {
      const text = fs.readFileSync(path.join(BACKEND_SRC, helper), 'utf8');
      const named = Array.from(text.matchAll(NAMED_IMPORT));
      expect([helper, Array.from(text.matchAll(MODULE_REFERENCE)).length]).toEqual([helper, named.length]);
      expect([helper, named.some(([, names]) => /\bRemediationService\b/.test(names))]).toEqual([helper, false]);
    }
  });

  it('the routers expose exactly the known write paths: remediation execute/approve/create and execute-remediation', () => {
    const routes = fs.readFileSync(path.join(BACKEND_SRC, 'routes/remediation.routes.ts'), 'utf8');
    const posts = Array.from(routes.matchAll(/router\.post\(\s*'([^']+)'/g)).map((m) => m[1]).sort();
    expect(posts).toEqual(['/', '/:id/approve', '/:id/execute', '/:id/reject']);
    const serviceCalls = Array.from(routes.matchAll(/service\.(\w+)\(/g)).map((m) => m[1]).sort();
    expect(serviceCalls).toEqual(['approve', 'createWorkflow', 'execute', 'getWorkflowWithAudit', 'listWorkflows', 'reject']);

    const controller = fs.readFileSync(path.join(BACKEND_SRC, 'controllers/cost-recommendations.controller.ts'), 'utf8');
    const controllerCalls = Array.from(controller.matchAll(/remediationService\.(\w+)\(/g)).map((m) => m[1]).sort();
    expect(controllerCalls).toEqual(['approve', 'closeUnexecuted', 'createWorkflow', 'execute']);
  });

  it('the frontend has no AWS SDK (no browser path can sign an AWS request)', () => {
    const roots = ['app', 'lib', 'components', 'hooks'].map((dir) => path.join(REPO_ROOT, dir)).filter((dir) => fs.existsSync(dir));
    expect(roots.length).toBeGreaterThan(0);
    const offenders = roots
      .flatMap((dir) => sourceFiles(dir, ['.ts', '.tsx', '.js', '.mjs']))
      .filter((file) => /@aws-sdk\/|from\s+['"]aws-sdk['"]/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(REPO_ROOT, file));
    expect(offenders).toEqual([]);
  });
});

describe('5. the allow-lists', () => {
  it('only stop_instance is an allowed action', () => {
    expect(ALLOWED_ACTIONS).toEqual(['stop_instance']);
  });

  it('only stop_instance has writes: CreateSnapshot + StopInstances to execute, and no other operation', () => {
    expect(Object.keys(ALLOWED_WRITE_COMMANDS)).toEqual(['stop_instance']);
    expect(ALLOWED_WRITE_COMMANDS.stop_instance).toEqual({ execute: ['CreateSnapshotCommand', 'StopInstancesCommand'] });
  });
});

describe('6. the approval path\'s executor file', () => {
  const text = fs.readFileSync(path.join(BACKEND_SRC, EXECUTOR), 'utf8');

  it('one client, one attempt', () => {
    expect(Array.from(text.matchAll(/new EC2Client\(/g))).toHaveLength(1);
    expect(text).toMatch(/new EC2Client\(\{ region, credentials: session, maxAttempts: 1 \}\)/);
  });

  it('never forces, hibernates or skips the shutdown, and stops only the one instance', () => {
    expect(text).not.toMatch(/\b(Force|Hibernate|SkipOsShutdown)\b/);
    expect(text).toContain('new StopInstancesCommand({ InstanceIds: [t.instanceId] })');
  });

  it('only the runner uses it', () => {
    const using = sourceFiles(BACKEND_SRC).filter((file) => /from\s+['"][^'"]*\/aws-writes['"]/.test(fs.readFileSync(file, 'utf8'))).map(rel);
    expect(using).toEqual(['services/remediation-execution/runner.ts']);
  });
});
