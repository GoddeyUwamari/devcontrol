/**
 * The customer role's policy set and the AWS calls the backend makes with it
 * agree.
 *
 * The recommended customer role is the AWS managed policies SecurityAudit and
 * ViewOnlyAccess plus the inline policy in lib/aws/customer-role-inline-policy.json
 * (the file the connect page shows). The managed policies are checked against
 * fixed snapshots of the approved versions in fixtures/iam/; checking for newer
 * AWS versions is a manual step, outside this test.
 *
 * Every AWS SDK command constructed in non-test source must have an entry in
 * COMMAND_TO_IAM. Then:
 *   - every read action must be allowed by the policy set;
 *   - no action used must match the inline Deny list;
 *   - no remediation write may be allowed: remediation never runs on this role.
 *
 * The evaluator models Effect, Action and Resource only. A statement with
 * anything else (NotAction, NotResource, Condition, Principal...) fails the
 * test instead of being skipped.
 *
 * This proves the policy documents and the code agree. It does not prove what
 * a real role in a real account allows; the founder's live check covers that.
 *
 * Role contract v2 (Compute Optimizer PR-1, founder-approved policy of Dec 4): v1's
 * policy set, DevControlReadExtras byte for byte, plus a second inline policy,
 * DevControlComputeOptimizerRead (lib/aws/customer-role-co-policy.json): exactly five
 * Compute Optimizer reads on "*" and an explicit Deny naming every Compute Optimizer
 * write in the Service Authorization Reference, plus prefix wildcards. It is not
 * published: the Connect page and the contract version stay v1. Commands that only
 * v2 grants are 'read-v2': the v1 checks above are unchanged and never cover them,
 * they must be refused by the v1 set (so their callers handle a v1 role), and
 * allowed by the v2 set. The Compute Optimizer actions and their access levels are
 * checked against a pinned copy of the SAR (fixtures/iam/compute-optimizer-sar-*.json).
 *
 * Role contract v2 also carries a third inline policy, DevControlDenyExtras
 * (lib/aws/customer-role-deny-extras-policy.json; founder rulings on Q5, Dec 7, and on G1,
 * Dec 19): two Deny statements naming exactly fourteen actions that AWS added to
 * SecurityAudit and ViewOnlyAccess: ten in v95/v49 on 2026-11-13 (six content reads, three
 * billed Access Analyzer checks, one SAR Write) and four in v96/v50 on 2026-12-09 (three
 * reads of AWS WAF request-log data, one SAR Permissions management). Exact names, no
 * wildcard, Resource "*". Each name is checked against the pinned SAR
 * (fixtures/iam/sar-deny-extras-2026-12-19.json).
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { scanBackend, scanSource } from './helpers/aws-sdk-scan';
import { actionMatches, groupByActionName, normalizeActionName } from './helpers/iam-action-name';

const INLINE_POLICY_FILE = path.join(__dirname, '..', '..', '..', 'lib', 'aws', 'customer-role-inline-policy.json');
const CO_POLICY_FILE = path.join(__dirname, '..', '..', '..', 'lib', 'aws', 'customer-role-co-policy.json');
const DENY_EXTRAS_POLICY_FILE = path.join(__dirname, '..', '..', '..', 'lib', 'aws', 'customer-role-deny-extras-policy.json');
const SAR_FILE = path.join(__dirname, 'fixtures', 'iam', 'compute-optimizer-sar-2026-12-04.json');
const DENY_EXTRAS_SAR_FILE = path.join(__dirname, 'fixtures', 'iam', 'sar-deny-extras-2026-12-19.json');
const TEMPLATE_DIR = path.join(__dirname, '..', '..', '..', 'lib', 'aws', 'cloudformation');
const SNAPSHOTS = [
  { name: 'SecurityAudit', version: 'v96', file: path.join(__dirname, 'fixtures', 'iam', 'SecurityAudit-v96.json') },
  { name: 'ViewOnlyAccess', version: 'v50', file: path.join(__dirname, 'fixtures', 'iam', 'ViewOnlyAccess-v50.json') },
];

const ACCOUNT_PLACEHOLDER = '<ACCOUNT_ID>';
const EXAMPLE_ACCOUNT = '123456789012';

// ---------------------------------------------------------------------------
// SDK command → IAM action
// ---------------------------------------------------------------------------

type CommandKind = 'read' | 'read-v2' | 'remediation-write' | 'platform';
interface CommandEntry {
  actions: string[];
  kind: CommandKind;
}

const read = (...actions: string[]): CommandEntry => ({ actions, kind: 'read' });
const write = (...actions: string[]): CommandEntry => ({ actions, kind: 'remediation-write' });
/** Granted by role contract v2 only (C4b); a v1 role is refused it. */
const readV2 = (...actions: string[]): CommandEntry => ({ actions, kind: 'read-v2' });

/** Keyed `<package>:<exported name>`. A paginator maps to the action of the command it sends. */
const COMMAND_TO_IAM: Record<string, CommandEntry> = {
  'client-ec2:DescribeInstancesCommand': read('ec2:DescribeInstances'),
  'client-ec2:DescribeVolumesCommand': read('ec2:DescribeVolumes'),
  'client-ec2:paginateDescribeVolumeStatus': read('ec2:DescribeVolumeStatus'),
  'client-ec2:DescribeSecurityGroupsCommand': read('ec2:DescribeSecurityGroups'),
  // PR-6a (D1): which listed VPCs are default VPCs (is-default filter), once per scanned region with VPCs.
  'client-ec2:DescribeVpcsCommand': read('ec2:DescribeVpcs'),
  'client-ec2:DescribeAddressesCommand': read('ec2:DescribeAddresses'),
  'client-ec2:DescribeReservedInstancesCommand': read('ec2:DescribeReservedInstances'),
  'client-ec2:DescribeRegionsCommand': read('ec2:DescribeRegions'),
  // Remediation approvals: whether an instance type has instance-store disks (SecurityAudit ec2:Describe*).
  'client-ec2:DescribeInstanceTypesCommand': read('ec2:DescribeInstanceTypes'),
  'client-rds:DescribeDBInstancesCommand': read('rds:DescribeDBInstances'),
  'client-rds:DescribeDBClustersCommand': read('rds:DescribeDBClusters'),
  'client-s3:ListBucketsCommand': read('s3:ListAllMyBuckets'),
  'client-s3:GetBucketLocationCommand': read('s3:GetBucketLocation'),
  'client-s3:GetBucketEncryptionCommand': read('s3:GetEncryptionConfiguration'),
  'client-s3:GetBucketAclCommand': read('s3:GetBucketAcl'),
  'client-s3:GetBucketPolicyCommand': read('s3:GetBucketPolicy'),
  'client-s3:GetBucketPolicyStatusCommand': read('s3:GetBucketPolicyStatus'),
  'client-s3:GetPublicAccessBlockCommand': read('s3:GetBucketPublicAccessBlock'),
  'client-s3:GetBucketOwnershipControlsCommand': read('s3:GetBucketOwnershipControls'),
  'client-s3:GetBucketLifecycleConfigurationCommand': read('s3:GetLifecycleConfiguration'),
  'client-s3:GetBucketTaggingCommand': read('s3:GetBucketTagging'),
  'client-s3-control:GetPublicAccessBlockCommand': read('s3:GetAccountPublicAccessBlock'),
  'client-lambda:ListFunctionsCommand': read('lambda:ListFunctions'),
  'client-lambda:ListTagsCommand': read('lambda:ListTags'),
  'client-elastic-load-balancing-v2:DescribeLoadBalancersCommand': read('elasticloadbalancing:DescribeLoadBalancers'),
  'client-elastic-load-balancing-v2:DescribeTagsCommand': read('elasticloadbalancing:DescribeTags'),
  // The low-activity rule's topology checks (FP PR 2b).
  'client-elastic-load-balancing-v2:DescribeTargetGroupsCommand': read('elasticloadbalancing:DescribeTargetGroups'),
  'client-elastic-load-balancing-v2:DescribeTargetHealthCommand': read('elasticloadbalancing:DescribeTargetHealth'),
  'client-elastic-load-balancing:DescribeLoadBalancersCommand': read('elasticloadbalancing:DescribeLoadBalancers'),
  'client-auto-scaling:DescribeAutoScalingInstancesCommand': read('autoscaling:DescribeAutoScalingInstances'),
  'client-cloudfront:ListDistributionsCommand': read('cloudfront:ListDistributions'),
  'client-cloudwatch:GetMetricDataCommand': read('cloudwatch:GetMetricData'),
  'client-cloudwatch:GetMetricStatisticsCommand': read('cloudwatch:GetMetricStatistics'),
  'client-cloudwatch:DescribeAlarmsCommand': read('cloudwatch:DescribeAlarms'),
  'client-cloudwatch-logs:DescribeLogGroupsCommand': read('logs:DescribeLogGroups'),
  'client-cloudwatch-logs:DescribeLogStreamsCommand': read('logs:DescribeLogStreams'),
  'client-ecs:DescribeServicesCommand': read('ecs:DescribeServices'),
  'client-eks:DescribeClusterCommand': read('eks:DescribeCluster'),
  // EKS extended support: the home region's clusters and every Kubernetes version's support status
  // (SecurityAudit eks:List*/eks:Describe*; ViewOnlyAccess names DescribeClusterVersions).
  'client-eks:ListClustersCommand': read('eks:ListClusters'),
  'client-eks:DescribeClusterVersionsCommand': read('eks:DescribeClusterVersions'),
  'client-dynamodb:DescribeTableCommand': read('dynamodb:DescribeTable'),
  'client-application-auto-scaling:DescribeScalableTargetsCommand': read('application-autoscaling:DescribeScalableTargets'),
  'client-backup:ListRecoveryPointsByResourceCommand': read('backup:ListRecoveryPointsByResource'),
  // C1: the old EBS snapshot rule (DescribeSnapshots/DescribeImages/DescribeVolumes and the
  // AWS Backup vault listing, which both managed policies grant).
  'client-ec2:DescribeSnapshotsCommand': read('ec2:DescribeSnapshots'),
  'client-ec2:DescribeImagesCommand': read('ec2:DescribeImages'),
  'client-backup:ListBackupVaultsCommand': read('backup:ListBackupVaults'),
  'client-backup:ListRecoveryPointsByBackupVaultCommand': read('backup:ListRecoveryPointsByBackupVault'),
  // C1 review S-3: locked snapshots are excluded (SecurityAudit ec2:Describe*, ViewOnlyAccess names it).
  'client-ec2:DescribeLockedSnapshotsCommand': read('ec2:DescribeLockedSnapshots'),
  // C2: the idle NAT gateway rule (SecurityAudit ec2:Describe*, ViewOnlyAccess names both).
  'client-ec2:DescribeNatGatewaysCommand': read('ec2:DescribeNatGateways'),
  'client-ec2:DescribeRouteTablesCommand': read('ec2:DescribeRouteTables'),
  'client-iam:ListUsersCommand': read('iam:ListUsers'),
  'client-iam:ListMFADevicesCommand': read('iam:ListMFADevices'),
  'client-iam:GetLoginProfileCommand': read('iam:GetLoginProfile'),
  'client-iam:ListAccessKeysCommand': read('iam:ListAccessKeys'),
  // The policy-set compare (AWS connect PR D1, connect-policy-compare.ts): the role's own policies.
  'client-iam:ListAttachedRolePoliciesCommand': read('iam:ListAttachedRolePolicies'),
  'client-iam:ListRolePoliciesCommand': read('iam:ListRolePolicies'),
  'client-iam:GetRolePolicyCommand': read('iam:GetRolePolicy'),
  // The remediation role's trust policy (Auto-Remediation PR-2, role-check.ts), read with the read role.
  'client-iam:GetRoleCommand': read('iam:GetRole'),
  'client-cost-explorer:GetCostAndUsageCommand': read('ce:GetCostAndUsage'),
  'client-resource-explorer-2:SearchCommand': read('resource-explorer-2:Search'),
  // Multi-region PR 1 (A5): whether a region has an index, before any Search (ViewOnlyAccess).
  'client-resource-explorer-2:GetIndexCommand': read('resource-explorer-2:GetIndex'),
  // Region-access PR 1: the region's default view, whose ARN every Search names (ViewOnlyAccess).
  'client-resource-explorer-2:GetDefaultViewCommand': read('resource-explorer-2:GetDefaultView'),
  'client-securityhub:GetEnabledStandardsCommand': read('securityhub:GetEnabledStandards'),
  'client-securityhub:DescribeStandardsCommand': read('securityhub:DescribeStandards'),
  'client-securityhub:GetFindingsCommand': read('securityhub:GetFindings'),
  // C4b, EC2 rightsizing and the post-connect optional capability: role contract v2 only.
  'client-compute-optimizer:GetEnrollmentStatusCommand': readV2('compute-optimizer:GetEnrollmentStatus'),
  'client-compute-optimizer:GetEC2InstanceRecommendationsCommand': readV2('compute-optimizer:GetEC2InstanceRecommendations'),
  // C4b-on ON-4: the idle read, EC2 instances only.
  'client-compute-optimizer:GetIdleRecommendationsCommand': readV2('compute-optimizer:GetIdleRecommendations'),

  // Remediation (services/remediation.service.ts, disabled; services/remediation-execution/aws-writes.ts, with the
  // customer's separate remediation role). None of these may ever be allowed by the onboarding role.
  'client-ec2:StopInstancesCommand': write('ec2:StopInstances'),
  // TagSpecifications on the snapshot also needs ec2:CreateTags.
  'client-ec2:CreateSnapshotCommand': write('ec2:CreateSnapshot', 'ec2:CreateTags'),
  'client-ec2:DeleteSnapshotCommand': write('ec2:DeleteSnapshot'),
  'client-ec2:DeleteVolumeCommand': write('ec2:DeleteVolume'),
  'client-ec2:ReleaseAddressCommand': write('ec2:ReleaseAddress'),
  'client-s3:PutBucketLifecycleConfigurationCommand': write('s3:PutLifecycleConfiguration'),
  'client-rds:ModifyDBInstanceCommand': write('rds:ModifyDBInstance'),

  // Sent with DevControl's own identity, never with the customer role.
  'client-sts:AssumeRoleCommand': { actions: ['sts:AssumeRole'], kind: 'platform' },
  // Proves which account the remediation session is in (platform-sts.ts). AWS needs no permission for it.
  'client-sts:GetCallerIdentityCommand': { actions: ['sts:GetCallerIdentity'], kind: 'platform' },
};

/** The only file allowed to construct a 'platform' command. */
const PLATFORM_FILES = new Set([path.join('services', 'platform-sts.ts')]);

/** The request resource for actions that are scoped by resource in the inline policy. */
const REQUEST_RESOURCE: Record<string, (account: string) => string> = {
  // Every Search names the region's default view (ViewArn, region-access PR 1), so AWS authorizes it against that view.
  'resource-explorer-2:Search': (account) =>
    `arn:aws:resource-explorer-2:us-east-1:${account}:view/default-view/00000000-0000-4000-8000-00000000000a`,
};

/** The 23 approved Deny actions (founder decision, Oct 26). */
const APPROVED_DENY = [
  's3:ListBucket',
  's3:GetObjectAcl',
  's3:GetObjectVersionAcl',
  's3:GetObjectTagging',
  's3-object-lambda:GetObjectAcl',
  's3-object-lambda:GetObjectVersionAcl',
  'ec2:DescribeInstanceAttribute',
  'ec2:DescribeLaunchTemplateVersions',
  'ec2:DescribeSpotFleetRequests',
  'ec2:DescribeSpotInstanceRequests',
  'autoscaling:DescribeLaunchConfigurations',
  'lambda:GetFunctionConfiguration',
  'lambda:ListVersionsByFunction',
  'ecs:DescribeTaskDefinition',
  'ecs:DescribeTasks',
  'rds:DownloadDBLogFilePortion',
  'cloudtrail:LookupEvents',
  'cloudformation:GetTemplate',
  'codepipeline:GetJobDetails',
  'elasticbeanstalk:DescribeConfigurationSettings',
  'batch:DescribeJobDefinitions',
  'security-ir:GetCaseAttachmentDownloadUrl',
  'cleanrooms:GetProtectedQuery',
];

const APPROVED_SEARCH_RESOURCE = `arn:aws:resource-explorer-2:*:${ACCOUNT_PLACEHOLDER}:view/*`;

/**
 * DevControlComputeOptimizerRead's Allow: exactly these five, on "*" (founder-approved policy, Dec 4; the fifth,
 * GetRDSDatabaseRecommendations, founder-approved Dec 16 before G6. Its projected-metrics read is not granted).
 */
const APPROVED_CO_READS = [
  'compute-optimizer:GetEnrollmentStatus',
  'compute-optimizer:GetEC2InstanceRecommendations',
  'compute-optimizer:GetECSServiceRecommendations',
  'compute-optimizer:GetIdleRecommendations',
  'compute-optimizer:GetRDSDatabaseRecommendations',
];
/** Every Compute Optimizer Write action in the SAR (2026-12-04): each must be named in the Deny, not only matched by a wildcard. */
const COMPUTE_OPTIMIZER_WRITES = [
  'compute-optimizer:UpdateEnrollmentStatus',
  'compute-optimizer:PutRecommendationPreferences',
  'compute-optimizer:DeleteRecommendationPreferences',
  'compute-optimizer:ExportAutoScalingGroupRecommendations',
  'compute-optimizer:ExportEBSVolumeRecommendations',
  'compute-optimizer:ExportEC2InstanceRecommendations',
  'compute-optimizer:ExportECSServiceRecommendations',
  'compute-optimizer:ExportIdleRecommendations',
  'compute-optimizer:ExportLambdaFunctionRecommendations',
  'compute-optimizer:ExportLicenseRecommendations',
  'compute-optimizer:ExportRDSDatabaseRecommendations',
];
/** The approved forward-looking Deny wildcards (founder-approved policy, Dec 4). */
const APPROVED_CO_DENY_WILDCARDS = [
  'compute-optimizer:Update*',
  'compute-optimizer:Put*',
  'compute-optimizer:Delete*',
  'compute-optimizer:Export*',
  'compute-optimizer:Create*',
  'compute-optimizer:Start*',
  'compute-optimizer:Tag*',
  'compute-optimizer:Untag*',
];
/** DevControlDenyComputeOptimizerWrites, in file order: the 11 named writes, then the wildcards. */
const APPROVED_CO_DENY = [...COMPUTE_OPTIMIZER_WRITES, ...APPROVED_CO_DENY_WILDCARDS];
/** The SAR's other Compute Optimizer reads (List or Read): none is granted by v2. */
const OTHER_CO_READS = [
  'compute-optimizer:DescribeRecommendationExportJobs',
  'compute-optimizer:GetAutoScalingGroupRecommendations',
  'compute-optimizer:GetEBSVolumeRecommendations',
  'compute-optimizer:GetEC2RecommendationProjectedMetrics',
  'compute-optimizer:GetECSServiceRecommendationProjectedMetrics',
  'compute-optimizer:GetEffectiveRecommendationPreferences',
  'compute-optimizer:GetEnrollmentStatusesForOrganization',
  'compute-optimizer:GetLambdaFunctionRecommendations',
  'compute-optimizer:GetLicenseRecommendations',
  'compute-optimizer:GetRDSDatabaseRecommendationProjectedMetrics',
  'compute-optimizer:GetRecommendationPreferences',
  'compute-optimizer:GetRecommendationSummaries',
];
/** The other IAM actions each approved read's API operation requires (the SAR's operations table, 2026-12-04). */
const APPROVED_CO_READ_DEPENDENCIES: Record<string, string[]> = {
  'compute-optimizer:GetEnrollmentStatus': [],
  'compute-optimizer:GetEC2InstanceRecommendations': ['ec2:DescribeInstances'],
  'compute-optimizer:GetECSServiceRecommendations': ['ecs:ListClusters', 'ecs:ListServices'],
  'compute-optimizer:GetIdleRecommendations': [],
  'compute-optimizer:GetRDSDatabaseRecommendations': ['rds:DescribeDBClusters', 'rds:DescribeDBInstances'],
};
/**
 * DevControlDenyExtras, statement by statement in file order (founder rulings on Q5, Dec 7, and G1, Dec 19):
 * exact names only, Resource "*". Q5 R1a-R1f (content reads) and R2a-R2d (billed checks, SAR Write);
 * G1 F1/F2 (apex: AWS WAF request-log data) and F1 (arc-region-switch: SAR Permissions management).
 */
const APPROVED_DENY_EXTRAS_CONTENT = [
  'airflow-serverless:GetWorkflow',
  'apex:GetStatistics',
  'apex:GetStatisticsTimeSeries',
  'apex:Search',
  'aws-external-anthropic:GetAgent',
  'aws-external-anthropic:GetSkill',
  'bedrock:ExportAutomatedReasoningPolicyVersion',
  'bedrock:GetAutomatedReasoningPolicyAnnotations',
  'bedrock:GetRetrievalInstruction',
];
const APPROVED_DENY_EXTRAS_BILLED_WRITE = [
  'access-analyzer:CheckAccessNotGranted',
  'access-analyzer:CheckNoNewAccess',
  'access-analyzer:CheckNoPublicAccess',
  'aidevops:DescribeSupportLevel',
  'arc-region-switch:GetResourcePolicy',
];
const APPROVED_DENY_EXTRAS = [...APPROVED_DENY_EXTRAS_CONTENT, ...APPROVED_DENY_EXTRAS_BILLED_WRITE];
/** Only SecurityAudit v96 grants these; every other denied name is granted by both managed policies. */
const GRANTED_BY_SECURITY_AUDIT_ONLY = ['apex:GetStatistics', 'apex:GetStatisticsTimeSeries', 'apex:Search'];
/**
 * Never in an Allow: each DevControlDenyExtras name an Allow entry names or matches, or that
 * matches it, compared through the one IAM normalization (any case is the same action).
 */
function denyNamesInAllows(denyNames: string[], allowEntries: string[]): string[] {
  return denyNames.flatMap((deny) => allowEntries.filter((allow) => actionMatches(allow, deny) || actionMatches(deny, allow)).map((allow) => `${deny} vs Allow ${allow}`));
}
/** IAM's limit on the aggregate size of a role's inline policies, white space not counted. */
const INLINE_POLICY_AGGREGATE_LIMIT = 10_240;

// ---------------------------------------------------------------------------
// Policy evaluation
// ---------------------------------------------------------------------------

interface Statement {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Action: string[];
  Resource: string[];
  source: string;
}

const MODELED_STATEMENT_KEYS = new Set(['Sid', 'Effect', 'Action', 'Resource']);
const MODELED_DOCUMENT_KEYS = new Set(['Version', 'Id', 'Statement']);

function stringList(value: unknown, where: string): string[] {
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.length === 0 || !list.every((v) => typeof v === 'string' && v !== '')) {
    throw new Error(`${where}: expected a non-empty string or string array`);
  }
  return list as string[];
}

/** The document's statements, or an error naming whatever the evaluator does not model. */
export function modeledStatements(name: string, document: unknown): Statement[] {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    throw new Error(`${name}: not a policy document`);
  }
  const doc = document as Record<string, unknown>;
  for (const key of Object.keys(doc)) {
    if (!MODELED_DOCUMENT_KEYS.has(key)) throw new Error(`${name}: unmodeled policy key "${key}"; the evaluator cannot check this document`);
  }
  if (doc.Version !== '2012-10-17') throw new Error(`${name}: unmodeled Version ${String(doc.Version)}`);
  const raw = Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement];
  return raw.map((stmt, i) => {
    const where = `${name} statement ${i}`;
    if (typeof stmt !== 'object' || stmt === null) throw new Error(`${where}: not an object`);
    const s = stmt as Record<string, unknown>;
    for (const key of Object.keys(s)) {
      if (!MODELED_STATEMENT_KEYS.has(key)) {
        throw new Error(`${where}${s.Sid ? ` (${String(s.Sid)})` : ''}: unmodeled key "${key}"; the evaluator does not model it and will not skip it`);
      }
    }
    if (s.Effect !== 'Allow' && s.Effect !== 'Deny') throw new Error(`${where}: unmodeled Effect ${String(s.Effect)}`);
    return {
      Sid: s.Sid as string | undefined,
      Effect: s.Effect,
      Action: stringList(s.Action, `${where} Action`),
      Resource: stringList(s.Resource, `${where} Resource`),
      source: name,
    };
  });
}

/** IAM wildcard match: `*` is any run of characters, `?` is one character. */
export function wildcardMatch(pattern: string, value: string, caseInsensitive: boolean): boolean {
  const body = pattern
    .split('')
    .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${body}$`, caseInsensitive ? 'is' : 's').test(value);
}

/** Action names through the one IAM normalization (helpers/iam-action-name.ts; Q5 ruling, PR-1b part 1 fix round). */
const matchesAction = (stmt: Statement, action: string) => stmt.Action.some((p) => actionMatches(p, action));
const matchesResource = (stmt: Statement, resource: string) => stmt.Resource.some((p) => wildcardMatch(p, resource, false));

export type Decision = 'allowed' | 'explicitDeny' | 'implicitDeny';

export function evaluate(statements: Statement[], action: string, resource: string): Decision {
  const applies = statements.filter((s) => matchesAction(s, action) && matchesResource(s, resource));
  if (applies.some((s) => s.Effect === 'Deny')) return 'explicitDeny';
  return applies.some((s) => s.Effect === 'Allow') ? 'allowed' : 'implicitDeny';
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function readJson(file: string): unknown {
  if (!fs.existsSync(file)) throw new Error(`missing policy file: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf-8'));
}

const inlineRaw = fs.readFileSync(INLINE_POLICY_FILE, 'utf-8');
const inlineDocument = readJson(INLINE_POLICY_FILE);
const coRaw = fs.readFileSync(CO_POLICY_FILE, 'utf-8');
const coDocument = readJson(CO_POLICY_FILE);
const denyExtrasRaw = fs.readFileSync(DENY_EXTRAS_POLICY_FILE, 'utf-8');
const denyExtrasDocument = readJson(DENY_EXTRAS_POLICY_FILE);
const sarRaw = fs.readFileSync(SAR_FILE, 'utf-8');
const sar = JSON.parse(sarRaw) as { retrievedOn: string; actions: Record<string, string>; operationActions: Record<string, string[]> };
const snapshotRaw = SNAPSHOTS.map((s) => fs.readFileSync(s.file, 'utf-8'));

const managedStatements = (only?: string) =>
  SNAPSHOTS.filter((s) => !only || s.name === only).flatMap((s) => modeledStatements(`${s.name} ${s.version}`, readJson(s.file)));

/** The full policy set, with the placeholder filled in with the example account. */
function policySet(raw: string = inlineRaw): Statement[] {
  const inline = JSON.parse(raw.split(ACCOUNT_PLACEHOLDER).join(EXAMPLE_ACCOUNT));
  return [...managedStatements(), ...modeledStatements('inline policy', inline)];
}
/** Role contract v2: the v1 set plus DevControlComputeOptimizerRead and DevControlDenyExtras. */
const coStatements = () => modeledStatements('DevControlComputeOptimizerRead', coDocument);
const denyExtrasStatements = () => modeledStatements('DevControlDenyExtras', denyExtrasDocument);
const policySetV2 = () => [...policySet(), ...coStatements(), ...denyExtrasStatements()];

const inlineStatements = () => modeledStatements('inline policy', inlineDocument);
const resourceFor = (action: string, account = EXAMPLE_ACCOUNT) => REQUEST_RESOURCE[action]?.(account) ?? '*';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('customer role: SDK calls against the policy set', () => {
  const scan = scanBackend();
  const usedKeys = new Set(scan.uses.map((u) => u.key));
  const entriesOfKind = (kind: CommandKind) =>
    [...usedKeys].filter((k) => COMMAND_TO_IAM[k]?.kind === kind).flatMap((k) => COMMAND_TO_IAM[k].actions.map((action) => ({ key: k, action })));

  it('reaches the SDK only in ways the scan models', () => {
    expect(scan.unmodeled).toEqual([]);
  });

  it('every constructed SDK command has an IAM mapping', () => {
    const unmapped = scan.uses.filter((u) => !COMMAND_TO_IAM[u.key]).map((u) => `${u.site}: ${u.key} has no IAM action in COMMAND_TO_IAM; add it and confirm the policy covers it`);
    expect(unmapped).toEqual([]);
  });

  it('every mapping is still used (the map is exactly the audited set)', () => {
    expect(Object.keys(COMMAND_TO_IAM).filter((k) => !usedKeys.has(k))).toEqual([]);
  });

  it('platform commands are only sent from the platform STS module', () => {
    const misplaced = scan.uses
      .filter((u) => COMMAND_TO_IAM[u.key]?.kind === 'platform')
      .filter((u) => !PLATFORM_FILES.has(u.site.slice(0, u.site.lastIndexOf(':'))));
    expect(misplaced).toEqual([]);
  });

  it('every read action is allowed by SecurityAudit + ViewOnlyAccess + the inline policy', () => {
    const statements = policySet();
    const notAllowed = entriesOfKind('read')
      .map(({ key, action }) => ({ key, action, decision: evaluate(statements, action, resourceFor(action)) }))
      .filter((r) => r.decision !== 'allowed')
      .map((r) => `${r.action} (${r.key}): ${r.decision}`);
    expect(notAllowed).toEqual([]);
  });

  it('no action used with the customer role matches the inline Deny list', () => {
    const denyPatterns = inlineStatements().filter((s) => s.Effect === 'Deny').flatMap((s) => s.Action);
    const hits = [...entriesOfKind('read'), ...entriesOfKind('remediation-write')]
      .flatMap(({ key, action }) => denyPatterns.filter((p) => actionMatches(p, action)).map((p) => `${action} (${key}) matches Deny ${p}`));
    // A hit means the feature needs a customer-role policy change: get approval,
    // update the docs and connect page, and plan the migration for existing roles.
    expect(hits).toEqual([]);
  });

  it('no remediation write action is allowed', () => {
    const statements = policySet();
    const allowed = entriesOfKind('remediation-write')
      .filter(({ action }) => evaluate(statements, action, '*') === 'allowed' || evaluate(statements, action, `arn:aws:ec2:us-east-1:${EXAMPLE_ACCOUNT}:instance/i-0`) === 'allowed')
      .map(({ key, action }) => `${action} (${key})`);
    expect(allowed).toEqual([]);
    expect(entriesOfKind('remediation-write').length).toBe(8);
  });

  it('no Allow statement names a remediation write action, at any resource scope', () => {
    const hits = policySet()
      .filter((s) => s.Effect === 'Allow')
      .flatMap((s) => entriesOfKind('remediation-write')
        .flatMap(({ key, action }) => s.Action.filter((p) => actionMatches(p, action))
          .map((p) => `${action} (${key}) matches Allow ${p} in ${s.source}${s.Sid ? ` ${s.Sid}` : ''} on ${s.Resource.join(', ')}`)));
    expect(hits).toEqual([]);
  });

  it('Resource Explorer Search is allowed only on the customer account\'s views', () => {
    const statements = policySet();
    const otherAccount = '9'.repeat(12);
    expect(evaluate(statements, 'resource-explorer-2:Search', resourceFor('resource-explorer-2:Search'))).toBe('allowed');
    expect(evaluate(statements, 'resource-explorer-2:Search', `arn:aws:resource-explorer-2:eu-west-1:${EXAMPLE_ACCOUNT}:view/v/0`)).toBe('allowed');
    expect(evaluate(statements, 'resource-explorer-2:Search', resourceFor('resource-explorer-2:Search', otherAccount))).toBe('implicitDeny');
    expect(evaluate(statements, 'resource-explorer-2:Search', `arn:aws:resource-explorer-2:us-east-1:${EXAMPLE_ACCOUNT}:managed-view/m/0`)).toBe('implicitDeny');
    // Region-access PR 1: with no view ARN to match there is nothing the view/* grant allows,
    // which is why a Search never goes without a ViewArn (no-viewless-search.static.test.ts).
    expect(evaluate(statements, 'resource-explorer-2:Search', '*')).toBe('implicitDeny');
  });

  it('GetIndex and GetDefaultView, asked before every Search, are allowed by the managed policies on "*"', () => {
    const statements = policySet();
    expect(evaluate(statements, 'resource-explorer-2:GetIndex', '*')).toBe('allowed');
    expect(evaluate(statements, 'resource-explorer-2:GetDefaultView', '*')).toBe('allowed');
  });

  it('every approved Deny action is explicitly denied by the policy set', () => {
    const statements = policySet();
    expect(APPROVED_DENY.filter((a) => evaluate(statements, a, '*') !== 'explicitDeny')).toEqual([]);
  });
});

describe('customer role: inline policy', () => {
  const statements = () => inlineStatements();
  const allows = () => statements().filter((s) => s.Effect === 'Allow');
  const denies = () => statements().filter((s) => s.Effect === 'Deny');

  it('the Deny is exactly the approved 23 actions, on every resource', () => {
    expect(APPROVED_DENY).toHaveLength(23);
    expect(denies()).toHaveLength(1);
    expect([...denies()[0].Action].sort()).toEqual([...APPROVED_DENY].sort());
    expect(denies()[0].Resource).toEqual(['*']);
  });

  it('the Allow grants only ce:GetCostAndUsage and resource-explorer-2:Search', () => {
    expect(allows().flatMap((s) => s.Action).sort()).toEqual(['ce:GetCostAndUsage', 'resource-explorer-2:Search']);
    expect(allows().flatMap((s) => s.Action).filter((a) => /[*?]/.test(a))).toEqual([]);
  });

  it('Cost Explorer is on "*" and Search uses exactly the approved placeholder ARN', () => {
    const byAction = (action: string) => allows().find((s) => s.Action.includes(action))!;
    expect(byAction('ce:GetCostAndUsage').Resource).toEqual(['*']);
    expect(byAction('resource-explorer-2:Search').Resource).toEqual([APPROVED_SEARCH_RESOURCE]);
    expect(inlineRaw.split(ACCOUNT_PLACEHOLDER)).toHaveLength(2);
  });

  it('has no account IDs, keys or customer values', () => {
    for (const [label, raw] of [['inline policy', inlineRaw], ...SNAPSHOTS.map((s, i) => [s.file, snapshotRaw[i]])]) {
      expect({ label, accountIds: raw.match(/(?<!\d)\d{12}(?!\d)/g) ?? [] }).toEqual({ label, accountIds: [] });
      expect({ label, keys: raw.match(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g) ?? [] }).toEqual({ label, keys: [] });
      expect({ label, roleArns: raw.match(/arn:aws:iam::/g) ?? [] }).toEqual({ label, roleArns: [] });
    }
  });
});

describe('customer role contract v2 (Compute Optimizer PR-1): DevControlComputeOptimizerRead, unpublished', () => {
  const scan = scanBackend();
  const usedKeys = new Set(scan.uses.map((u) => u.key));
  const entriesOfKind = (kind: CommandKind) =>
    [...usedKeys].filter((k) => COMMAND_TO_IAM[k]?.kind === kind).flatMap((k) => COMMAND_TO_IAM[k].actions.map((action) => ({ key: k, action })));
  const sarActions = () => Object.keys(sar.actions).map((a) => `compute-optimizer:${a}`);
  const accessOf = (action: string) => sar.actions[action.slice('compute-optimizer:'.length)];
  const coAllow = () => coStatements().filter((s) => s.Effect === 'Allow');
  const coDeny = () => coStatements().filter((s) => s.Effect === 'Deny');
  const readExtrasDenyPatterns = () => inlineStatements().filter((s) => s.Effect === 'Deny').flatMap((s) => s.Action);

  it('the v2-only commands the code constructs are exactly the three EC2 rightsizing reads', () => {
    expect(entriesOfKind('read-v2').map((e) => e.action).sort()).toEqual(['compute-optimizer:GetEC2InstanceRecommendations', 'compute-optimizer:GetEnrollmentStatus', 'compute-optimizer:GetIdleRecommendations']);
    // No other Compute Optimizer command (no write, export, preference or organization call) is constructed anywhere.
    expect([...usedKeys].filter((k) => k.startsWith('client-compute-optimizer:')).sort()).toEqual([
      'client-compute-optimizer:GetEC2InstanceRecommendationsCommand',
      'client-compute-optimizer:GetEnrollmentStatusCommand',
      'client-compute-optimizer:GetIdleRecommendationsCommand',
    ]);
  });

  it('every v2-only read is refused by the v1 policy set: the code must handle a v1 role', () => {
    const statements = policySet();
    expect(entriesOfKind('read-v2').map(({ action }) => `${action}: ${evaluate(statements, action, '*')}`))
      .toEqual(entriesOfKind('read-v2').map(({ action }) => `${action}: implicitDeny`));
  });

  it('every read and every v2-only read is allowed by SecurityAudit + ViewOnlyAccess + the three v2 inline policies', () => {
    const statements = policySetV2();
    const notAllowed = [...entriesOfKind('read'), ...entriesOfKind('read-v2')]
      .map(({ key, action }) => ({ key, action, decision: evaluate(statements, action, resourceFor(action)) }))
      .filter((r) => r.decision !== 'allowed')
      .map((r) => `${r.action} (${r.key}): ${r.decision}`);
    expect(notAllowed).toEqual([]);
  });

  it('no action used with the customer role matches a v2 Deny, and no remediation write is allowed by v2', () => {
    const denyPatterns = policySetV2().filter((s) => s.Effect === 'Deny').flatMap((s) => s.Action);
    const hits = [...entriesOfKind('read'), ...entriesOfKind('read-v2'), ...entriesOfKind('remediation-write')]
      .flatMap(({ key, action }) => denyPatterns.filter((p) => actionMatches(p, action)).map((p) => `${action} (${key}) matches Deny ${p}`));
    expect(hits).toEqual([]);
    const statements = policySetV2();
    expect(entriesOfKind('remediation-write').filter(({ action }) => evaluate(statements, action, '*') === 'allowed')).toEqual([]);
  });

  describe('the pinned SAR (fixtures/iam/compute-optimizer-sar-2026-12-04.json)', () => {
    it('is the dated copy: 28 actions, 11 Write, 15 List, 2 Read', () => {
      expect(sar.retrievedOn).toBe('2026-12-04');
      const levels = Object.values(sar.actions).reduce<Record<string, number>>((n, level) => ({ ...n, [level]: (n[level] ?? 0) + 1 }), {});
      expect(levels).toEqual({ List: 15, Read: 2, Write: 11 });
    });

    it('every Compute Optimizer action in the SAR is classified: an approved read, a named write, or another read', () => {
      const classified = new Set([...APPROVED_CO_READS, ...COMPUTE_OPTIMIZER_WRITES, ...OTHER_CO_READS]);
      expect(classified.size).toBe(APPROVED_CO_READS.length + COMPUTE_OPTIMIZER_WRITES.length + OTHER_CO_READS.length);
      expect(sarActions().filter((a) => !classified.has(a))).toEqual([]);
      expect([...classified].filter((a) => !sarActions().includes(a))).toEqual([]);
      expect(COMPUTE_OPTIMIZER_WRITES.filter((a) => accessOf(a) !== 'Write')).toEqual([]);
      expect(OTHER_CO_READS.filter((a) => !['List', 'Read'].includes(accessOf(a)))).toEqual([]);
    });

    it('the five approved reads exist and are List actions', () => {
      expect(APPROVED_CO_READS.map((a) => `${a}: ${accessOf(a)}`)).toEqual(APPROVED_CO_READS.map((a) => `${a}: List`));
    });

    it('each approved read\'s dependent actions are the pinned ones, granted by SecurityAudit and by ViewOnlyAccess, and not denied by v2', () => {
      const v2 = policySetV2();
      const denies = readExtrasDenyPatterns();
      for (const [action, dependencies] of Object.entries(APPROVED_CO_READ_DEPENDENCIES)) {
        const operation = action.slice('compute-optimizer:'.length);
        expect({ action, dependencies: sar.operationActions[operation].filter((a) => a !== action).sort() }).toEqual({ action, dependencies: [...dependencies].sort() });
        expect(sar.operationActions[operation]).toContain(action);
        for (const dependency of dependencies) {
          expect({ dependency, securityAudit: evaluate(managedStatements('SecurityAudit'), dependency, '*') }).toEqual({ dependency, securityAudit: 'allowed' });
          expect({ dependency, viewOnly: evaluate(managedStatements('ViewOnlyAccess'), dependency, '*') }).toEqual({ dependency, viewOnly: 'allowed' });
          expect({ dependency, readExtrasDeny: denies.filter((p) => actionMatches(p, dependency)) }).toEqual({ dependency, readExtrasDeny: [] });
          expect({ dependency, v2: evaluate(v2, dependency, '*') }).toEqual({ dependency, v2: 'allowed' });
        }
      }
      expect(Object.keys(APPROVED_CO_READ_DEPENDENCIES).sort()).toEqual([...APPROVED_CO_READS].sort());
    });
  });

  describe('DevControlComputeOptimizerRead (lib/aws/customer-role-co-policy.json)', () => {
    it('has exactly one Allow and one Deny, both on "*", and no NotAction, NotResource or Condition', () => {
      const doc = coDocument as { Statement: Array<Record<string, unknown>> };
      expect(doc.Statement.map((s) => [s.Sid, s.Effect, s.Resource])).toEqual([
        ['DevControlComputeOptimizerRead', 'Allow', '*'],
        ['DevControlDenyComputeOptimizerWrites', 'Deny', '*'],
      ]);
      expect(doc.Statement.map((s) => Object.keys(s).sort())).toEqual([
        ['Action', 'Effect', 'Resource', 'Sid'],
        ['Action', 'Effect', 'Resource', 'Sid'],
      ]);
      expect(coRaw).not.toMatch(/NotAction|NotResource|Condition/);
    });

    it('the Allow is exactly the five approved reads, with no wildcard', () => {
      expect(coAllow()).toHaveLength(1);
      expect(coAllow()[0].Action).toEqual(APPROVED_CO_READS);
      expect(coAllow()[0].Action.filter((a) => /[*?]/.test(a))).toEqual([]);
      expect(coAllow()[0].Resource).toEqual(['*']);
    });

    it('the Deny is exactly the 11 named writes and the approved wildcards; every SAR write is named literally', () => {
      expect(COMPUTE_OPTIMIZER_WRITES).toHaveLength(11);
      expect(coDeny()).toHaveLength(1);
      expect(coDeny()[0].Action).toEqual(APPROVED_CO_DENY);
      expect(coDeny()[0].Resource).toEqual(['*']);
      const named = new Set(coDeny()[0].Action);
      expect(sarActions().filter((a) => accessOf(a) === 'Write' && !named.has(a))).toEqual([]);
    });

    it('every Deny pattern, expanded against the SAR, matches Write actions only, and none of the approved or other reads', () => {
      const reads = new Set([...APPROVED_CO_READS, ...OTHER_CO_READS]);
      const expansion = coDeny()[0].Action.map((pattern) => ({ pattern, matches: sarActions().filter((a) => actionMatches(pattern, a)) }));
      expect(expansion.flatMap(({ pattern, matches }) => matches.filter((a) => accessOf(a) !== 'Write').map((a) => `${pattern} matches ${a} (${accessOf(a)})`))).toEqual([]);
      expect(expansion.flatMap(({ pattern, matches }) => matches.filter((a) => reads.has(a)).map((a) => `${pattern} matches ${a}`))).toEqual([]);
      // Every wildcard is a write verb, so no future read can fall under it either.
      expect(APPROVED_CO_DENY_WILDCARDS.filter((w) => /^compute-optimizer:(Get|List|Describe)/i.test(w))).toEqual([]);
    });

    it('under v2: the five reads are allowed, every SAR write is explicitly denied, every other Compute Optimizer read is not granted', () => {
      const v2 = policySetV2();
      // Founder scope, Dec 16: the RDS rightsizing read only, never its projected-metrics read.
      expect(evaluate(v2, 'compute-optimizer:GetRDSDatabaseRecommendations', '*')).toBe('allowed');
      expect(evaluate(v2, 'compute-optimizer:GetRDSDatabaseRecommendationProjectedMetrics', '*')).toBe('implicitDeny');
      expect(APPROVED_CO_READS.filter((a) => evaluate(v2, a, '*') !== 'allowed')).toEqual([]);
      expect(sarActions().filter((a) => accessOf(a) === 'Write' && evaluate(v2, a, '*') !== 'explicitDeny')).toEqual([]);
      expect(OTHER_CO_READS.map((a) => `${a}: ${evaluate(v2, a, '*')}`)).toEqual(OTHER_CO_READS.map((a) => `${a}: implicitDeny`));
      expect(APPROVED_DENY.filter((a) => evaluate(v2, a, '*') !== 'explicitDeny')).toEqual([]);
    });

    it('the refreshed managed policies, and v1 as a whole, grant no Compute Optimizer action', () => {
      expect(sarActions().filter((a) => evaluate(managedStatements(), a, '*') !== 'implicitDeny')).toEqual([]);
      expect(sarActions().filter((a) => evaluate(policySet(), a, '*') !== 'implicitDeny')).toEqual([]);
      expect(inlineStatements().flatMap((s) => s.Action).filter((a) => a.toLowerCase().startsWith('compute-optimizer'))).toEqual([]);
    });

    it(`the three v2 inline policies together stay under IAM's ${INLINE_POLICY_AGGREGATE_LIMIT}-character aggregate limit`, () => {
      const minified = (raw: string) => JSON.stringify(JSON.parse(raw.split(ACCOUNT_PLACEHOLDER).join(EXAMPLE_ACCOUNT))).length;
      expect([minified(inlineRaw), minified(coRaw), minified(denyExtrasRaw)]).toEqual([1104, 1221, 691]);
      expect(minified(inlineRaw) + minified(coRaw) + minified(denyExtrasRaw)).toBeLessThan(INLINE_POLICY_AGGREGATE_LIMIT);
    });

    it('has no account IDs, keys or customer values (the policy and the SAR fixture)', () => {
      for (const [label, raw] of [['co policy', coRaw], ['sar fixture', sarRaw]]) {
        expect({ label, accountIds: raw.match(/(?<!\d)\d{12}(?!\d)/g) ?? [] }).toEqual({ label, accountIds: [] });
        expect({ label, keys: raw.match(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g) ?? [] }).toEqual({ label, keys: [] });
        expect({ label, arns: raw.match(/arn:aws:/g) ?? [] }).toEqual({ label, arns: [] });
      }
    });
  });

  describe('DevControlDenyExtras (lib/aws/customer-role-deny-extras-policy.json)', () => {
    const doc = () => denyExtrasDocument as { Version: string; Statement: Array<Record<string, unknown>> };

    it('is exactly the two approved Deny statements, on "*", with no Allow, NotAction, NotResource or Condition', () => {
      expect(Object.keys(doc())).toEqual(['Version', 'Statement']);
      expect(doc().Statement.map((s) => [s.Sid, s.Effect, s.Resource])).toEqual([
        ['DevControlDenyContentReads', 'Deny', '*'],
        ['DevControlDenyBilledAndWriteLevelActions', 'Deny', '*'],
      ]);
      expect(doc().Statement.map((s) => Object.keys(s))).toEqual([
        ['Sid', 'Effect', 'Action', 'Resource'],
        ['Sid', 'Effect', 'Action', 'Resource'],
      ]);
      expect(denyExtrasRaw).not.toMatch(/NotAction|NotResource|Condition|"Allow"/);
    });

    it('names exactly the fourteen approved actions, in order, spelled exactly, with no wildcard', () => {
      expect(APPROVED_DENY_EXTRAS).toHaveLength(14);
      expect(doc().Statement.map((s) => s.Action)).toEqual([APPROVED_DENY_EXTRAS_CONTENT, APPROVED_DENY_EXTRAS_BILLED_WRITE]);
      expect(denyExtrasStatements().flatMap((s) => s.Action).filter((a) => /[*?]/.test(a))).toEqual([]);
      const names = groupByActionName(denyExtrasStatements().flatMap((s) => s.Action).map((a) => [a, null] as const), 'values');
      expect([names.conflicts, names.groups.size]).toEqual([[], 14]);
    });

    it('each of the fourteen is granted by SecurityAudit v96 and, but for the three apex names, by ViewOnlyAccess v50, so only an explicit Deny removes it', () => {
      for (const action of APPROVED_DENY_EXTRAS) {
        expect({ action, securityAudit: evaluate(managedStatements('SecurityAudit'), action, '*') }).toEqual({ action, securityAudit: 'allowed' });
        expect({ action, viewOnly: evaluate(managedStatements('ViewOnlyAccess'), action, '*') }).toEqual({ action, viewOnly: GRANTED_BY_SECURITY_AUDIT_ONLY.includes(action) ? 'implicitDeny' : 'allowed' });
        expect({ action, v1: evaluate(policySet(), action, '*') }).toEqual({ action, v1: 'allowed' });
      }
    });

    it('under v2 each of the fourteen is explicitly denied, by DevControlDenyExtras itself', () => {
      const v2 = policySetV2();
      expect(APPROVED_DENY_EXTRAS.filter((a) => evaluate(v2, a, '*') !== 'explicitDeny')).toEqual([]);
      const withoutIt = [...policySet(), ...coStatements()];
      expect(APPROVED_DENY_EXTRAS.filter((a) => evaluate(withoutIt, a, '*') !== 'allowed')).toEqual([]);
    });

    it('denies nothing DevControl allows or uses: no Deny name matches an Allow of the role\'s inline policies or any action the code sends', () => {
      const inlineAllows = [...inlineStatements(), ...coStatements()].filter((s) => s.Effect === 'Allow').flatMap((s) => s.Action);
      const scan = scanBackend();
      const used = [...new Set(scan.uses.map((u) => u.key))].flatMap((k) => COMMAND_TO_IAM[k]?.actions ?? []);
      expect(used.length).toBeGreaterThan(50);
      const hits = [
        ...denyNamesInAllows(APPROVED_DENY_EXTRAS, inlineAllows),
        ...APPROVED_DENY_EXTRAS.flatMap((deny) => used.filter((action) => actionMatches(deny, action)).map((action) => `${deny} vs used ${action}`)),
      ];
      expect(hits).toEqual([]);
    });

    it('the never-in-Allow check compares names case-insensitively: a denied name in any case, in an Allow, is caught', () => {
      const respelled = ['aidevops:describesupportlevel', 'BEDROCK:GetRetrievalInstruction', 'Access-Analyzer:checkNoNewAccess*'];
      expect(denyNamesInAllows(APPROVED_DENY_EXTRAS, respelled)).toEqual([
        'bedrock:GetRetrievalInstruction vs Allow BEDROCK:GetRetrievalInstruction',
        'access-analyzer:CheckNoNewAccess vs Allow Access-Analyzer:checkNoNewAccess*',
        'aidevops:DescribeSupportLevel vs Allow aidevops:describesupportlevel',
      ]);
      expect(denyNamesInAllows(APPROVED_DENY_EXTRAS, ['bedrock:GetRetrievalInstructions', 'access-analyzer:ValidatePolicy'])).toEqual([]);
    });

    it('is pinned: these exact bytes (Q5 §5.1, founder-approved Dec 7; four Denies added, founder-approved Dec 19), and the backend copy is byte-identical', () => {
      expect(createHash('sha256').update(fs.readFileSync(DENY_EXTRAS_POLICY_FILE)).digest('hex'))
        .toBe('ccb1ede4327b3f519ef436a4da9fff7588c5c4502a949c5295b431edaccb7585');
      const backendCopy = path.join(__dirname, '..', 'config', 'customer-role-deny-extras-policy.json');
      expect(fs.readFileSync(backendCopy, 'utf-8')).toBe(denyExtrasRaw);
    });

    describe('the pinned SAR for the seven services (fixtures/iam/sar-deny-extras-2026-12-19.json)', () => {
      type DenySar = {
        retrievedOn: string;
        services: Record<string, { page: string; actions: Record<string, string> }>;
        denied: Record<string, { q5?: string; g1?: string; level: string; permissionOnly: boolean; resourceTypes: string[]; description: string }>;
      };
      const denySarRaw = fs.readFileSync(DENY_EXTRAS_SAR_FILE, 'utf-8');
      const denySar = JSON.parse(denySarRaw) as DenySar;
      /** The access level recorded for each (Q5: q5-managed-policy-review.md §3.2, §9; G1: g1-refresh-1219.md §3). */
      const REVIEWED_LEVELS: Record<string, string> = {
        'airflow-serverless:GetWorkflow': 'Read',
        'aws-external-anthropic:GetAgent': 'Read',
        'aws-external-anthropic:GetSkill': 'Read',
        'bedrock:ExportAutomatedReasoningPolicyVersion': 'Read',
        'bedrock:GetAutomatedReasoningPolicyAnnotations': 'Read',
        'bedrock:GetRetrievalInstruction': 'Read',
        'access-analyzer:CheckAccessNotGranted': 'Read',
        'access-analyzer:CheckNoNewAccess': 'Read',
        'access-analyzer:CheckNoPublicAccess': 'Read',
        'aidevops:DescribeSupportLevel': 'Write',
        'apex:GetStatistics': 'Read',
        'apex:GetStatisticsTimeSeries': 'Read',
        'apex:Search': 'Read',
        'arc-region-switch:GetResourcePolicy': 'Permissions management, Write',
      };
      /** The SAR lists these in the page's permission-only table ("P:" in the pinned copy). */
      const PERMISSION_ONLY = ['apex:GetStatistics', 'apex:GetStatisticsTimeSeries', 'apex:Search', 'arc-region-switch:GetResourcePolicy'];

      it('is the dated public copy: seven prefixes, each from its SAR page on docs.aws.amazon.com', () => {
        expect(denySar.retrievedOn).toBe('2026-12-19');
        expect(Object.keys(denySar.services).sort()).toEqual(['access-analyzer', 'aidevops', 'airflow-serverless', 'apex', 'arc-region-switch', 'aws-external-anthropic', 'bedrock']);
        expect(Object.values(denySar.services).map((s) => s.page).filter((u) => !/^https:\/\/docs\.aws\.amazon\.com\/service-authorization\/latest\/reference\/list_[a-z0-9-]+\.html$/.test(u))).toEqual([]);
        expect(Object.values(denySar.services).every((s) => Object.keys(s.actions).length > 0)).toBe(true);
      });

      it('each of the fourteen Deny names exists in the SAR, spelled exactly (case too), with its recorded access level', () => {
        expect(Object.keys(denySar.denied)).toEqual(APPROVED_DENY_EXTRAS);
        const rows = APPROVED_DENY_EXTRAS.map((action) => {
          const [prefix, name] = [action.slice(0, action.indexOf(':')), action.slice(action.indexOf(':') + 1)];
          const actions = denySar.services[prefix]?.actions ?? {};
          return {
            action,
            exact: actions[name],
            sameNameAnyCase: Object.keys(actions).filter((a) => normalizeActionName(a) === normalizeActionName(name)),
            pinned: denySar.denied[action].level,
            permissionOnly: denySar.denied[action].permissionOnly,
          };
        });
        expect(rows).toEqual(APPROVED_DENY_EXTRAS.map((action) => {
          const name = action.slice(action.indexOf(':') + 1);
          const permissionOnly = PERMISSION_ONLY.includes(action);
          const level = REVIEWED_LEVELS[action];
          return { action, exact: permissionOnly ? `P:${level}` : level, sameNameAnyCase: [name], pinned: level, permissionOnly };
        }));
      });

      it('has no account IDs, keys or ARNs', () => {
        expect(denySarRaw.match(/(?<!\d)\d{12}(?!\d)/g) ?? []).toEqual([]);
        expect(denySarRaw.match(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g) ?? []).toEqual([]);
        expect(denySarRaw.match(/arn:aws:/g) ?? []).toEqual([]);
      });
    });

    it('has no account IDs, keys or ARNs', () => {
      expect(denyExtrasRaw.match(/(?<!\d)\d{12}(?!\d)/g) ?? []).toEqual([]);
      expect(denyExtrasRaw.match(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g) ?? []).toEqual([]);
      expect(denyExtrasRaw.match(/arn:aws:/g) ?? []).toEqual([]);
    });
  });

  describe('template v2', () => {
    const v1Text = () => fs.readFileSync(path.join(TEMPLATE_DIR, 'devcontrol-role.v1.template.json'), 'utf8');
    const v2Text = () => fs.readFileSync(path.join(TEMPLATE_DIR, 'devcontrol-role.v2.template.json'), 'utf8');

    /** The exact text of the Policies entry named `name`: from its `{` to its matching `}`, strings honoured. */
    function policyEntryText(text: string, name: string): string {
      const at = text.indexOf(`"PolicyName": "${name}"`);
      if (at < 0 || text.indexOf(`"PolicyName": "${name}"`, at + 1) >= 0) throw new Error(`${name}: not exactly once`);
      const open = text.lastIndexOf('{', at);
      let depth = 0;
      let inString = false;
      for (let i = open; i < text.length; i++) {
        const c = text[i];
        if (inString) {
          if (c === '\\') i++;
          else if (c === '"') inString = false;
        } else if (c === '"') inString = true;
        else if (c === '{') depth++;
        else if (c === '}' && --depth === 0) return text.slice(open, i + 1);
      }
      throw new Error(`${name}: unbalanced`);
    }

    it('parses, and its DevControlReadExtras is byte-identical to v1\'s', () => {
      expect(() => JSON.parse(v2Text())).not.toThrow();
      expect(policyEntryText(v2Text(), 'DevControlReadExtras')).toBe(policyEntryText(v1Text(), 'DevControlReadExtras'));
      expect(policyEntryText(v2Text(), 'DevControlReadExtras')).not.toMatch(/compute-optimizer|DenyExtras|airflow|anthropic|bedrock|access-analyzer|aidevops|apex|arc-region-switch/i);
    });

    it('carries DevControlDenyExtras as the file\'s exact text, indented, after DevControlComputeOptimizerRead', () => {
      const fileText = denyExtrasRaw.trimEnd().split('\n').map((line, i) => (i === 0 ? line : `${' '.repeat(12)}${line}`)).join('\n');
      expect(policyEntryText(v2Text(), 'DevControlDenyExtras')).toBe(
        `{\n            "PolicyName": "DevControlDenyExtras",\n            "PolicyDocument": ${fileText}\n          }`,
      );
      expect(v2Text().indexOf('"PolicyName": "DevControlDenyExtras"')).toBeGreaterThan(v2Text().indexOf('"PolicyName": "DevControlComputeOptimizerRead"'));
    });

    it('is v1 plus DevControlComputeOptimizerRead and DevControlDenyExtras (these exact files), the version label and its own two descriptions, nothing else', () => {
      const v1 = JSON.parse(v1Text());
      const v2 = JSON.parse(v2Text());
      const role = v2.Resources.DevControlRole.Properties;
      expect(role.Policies.map((p: { PolicyName: string }) => p.PolicyName)).toEqual(['DevControlReadExtras', 'DevControlComputeOptimizerRead', 'DevControlDenyExtras']);
      expect(role.Policies[1].PolicyDocument).toEqual(coDocument);
      expect(role.Policies[2].PolicyDocument).toEqual(denyExtrasDocument);
      expect(role.ManagedPolicyArns).toEqual(['arn:aws:iam::aws:policy/SecurityAudit', 'arn:aws:iam::aws:policy/job-function/ViewOnlyAccess']);
      expect(v2.Outputs.TemplateVersion.Value).toBe('2');
      // Founder ruling Dec 9 (review M-1): v2's two descriptions are re-cut; v1's are hosted and locked.
      expect(v2.Description).toBe('DevControl connection role (template v2)');
      expect(role.Description).toBe('Role DevControl assumes to read AWS configuration and metadata. Its inline policies deny content reads and Compute Optimizer changes.');
      // Undo exactly those changes and v2 is v1.
      role.Policies.pop();
      role.Policies.pop();
      role.Description = v1.Resources.DevControlRole.Properties.Description;
      v2.Outputs.TemplateVersion.Value = '1';
      v2.Description = v1.Description;
      expect(v2).toEqual(v1);
    });

    it('is prepared, not offered (PR-1b part 2): the manifest pins v1 and v2, and v1 keeps its pinned bytes', () => {
      const manifest = JSON.parse(fs.readFileSync(path.join(TEMPLATE_DIR, 'published-templates.json'), 'utf8'));
      expect(Object.keys(manifest)).toEqual(['1', '2']);
      expect(createHash('sha256').update(fs.readFileSync(path.join(TEMPLATE_DIR, 'devcontrol-role.v2.template.json'))).digest('hex'))
        .toBe(manifest['2'].sourceSha256);
      // Offered is customer-role-template.ts's CURRENT_TEMPLATE_VERSION, pinned to '1' by customer-role-template.static.test.ts TT9.
      // Also pinned by customer-role-template.static.test.ts TT9.
      expect(createHash('sha256').update(fs.readFileSync(path.join(TEMPLATE_DIR, 'devcontrol-role.v1.template.json'))).digest('hex'))
        .toBe('be50a2ead56e1052db83832692b388c0f42d0fafe8b3308e015b5888a974b0fe');
    });

    it('has no account IDs or keys, and no NotAction anywhere', () => {
      const raw = v2Text();
      expect(raw.match(/(?<!\d)\d{12}(?!\d)/g) ?? []).toEqual([]);
      expect(raw.match(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g) ?? []).toEqual([]);
      expect(raw).not.toMatch(/NotAction|NotResource/);
    });
  });
});

describe('offline policy lint (scripts/lint-customer-role-policies.py): the allowlists, the pins and the CI step', () => {
  const REPO = path.join(__dirname, '..', '..', '..');
  const script = fs.readFileSync(path.join(REPO, 'scripts', 'lint-customer-role-policies.py'), 'utf8');
  const requirements = fs.readFileSync(path.join(REPO, 'scripts', 'policy-lint-requirements.txt'), 'utf8');
  const ci = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8');

  it('allow-lists exactly the four forward Deny wildcards, which are Deny-only and match no SAR action', () => {
    const tuple = /ALLOWED_UNKNOWN_DENY_ACTIONS = \(([^)]*)\)/.exec(script);
    expect(tuple).toBeTruthy();
    const allowed = [...tuple![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(allowed).toEqual(['compute-optimizer:Create*', 'compute-optimizer:Start*', 'compute-optimizer:Tag*', 'compute-optimizer:Untag*']);
    const sarActions = Object.keys(sar.actions).map((a) => `compute-optimizer:${a}`);
    const matchingNothing = coStatements().filter((s) => s.Effect === 'Deny').flatMap((s) => s.Action)
      .filter((p) => !sarActions.some((a) => actionMatches(p, a)));
    expect(matchingNothing).toEqual(allowed);
    expect(coStatements().filter((s) => s.Effect === 'Allow').flatMap((s) => s.Action).filter((a) => allowed.includes(a))).toEqual([]);
  });

  const tupleIn = (name: string): string[] => {
    const tuple = new RegExp(`^${name} = \\(([^)]*)\\)`, 'm').exec(script);
    expect({ name, found: Boolean(tuple) }).toEqual({ name, found: true });
    return [...tuple![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  };

  it('checks all fourteen DevControlDenyExtras names, tool-independently, against every Allow (deny-only)', () => {
    expect(tupleIn('DENY_EXTRAS_ACTIONS')).toEqual(APPROVED_DENY_EXTRAS);
    expect(script.match(/for name, entry in deny_extras_in_allow\((template_statements\(template\)|statements\(document\))\):/g)).toHaveLength(2);
    expect(/def deny_extras_in_allow[\s\S]*?\n\n\n/.exec(script)![0]).toContain('for name in DENY_EXTRAS_ACTIONS if');
    expect(script).toMatch(/\(\('deny-extras-moved', DENY_EXTRAS_MOVED_CASE\), \('deny-extras-lower', DENY_EXTRAS_LOWER_CASE\)\):[\s\S]*?for name in DENY_EXTRAS_ACTIONS for where in \(DENY_EXTRAS_POLICY_FILE\.name, 'devcontrol-role\.v2\.template\.json'\)/);
  });

  it('fails any Allow + NotAction in every template and policy file, tool-independently (founder ruling F2)', () => {
    // The whole document is walked, every template (v1, v2) and every policy file; a Deny + NotAction is not reported by it.
    const walker = /def allow_not_actions[\s\S]*?\n\n\n/.exec(script)![0];
    expect(walker).toContain("if node.get('Effect') == 'Allow' and 'NotAction' in node:");
    expect(script.match(/not_actions = allow_not_actions\((template|document)\)/g)).toEqual(['not_actions = allow_not_actions(template)', 'not_actions = allow_not_actions(document)']);
    expect(script.match(/unexplained\.append\(\('allow-notaction', (template_file|policy)\.name, desc\)\)/g)).toHaveLength(2);
    // Its self-test: Allow + NotAction in v1, v2 and the policy file; Deny + NotAction valid and unknown; today's files.
    expect(script).toContain("ALLOW_NOT_ACTION_WHERE = ('customer-role-inline-policy.json', 'devcontrol-role.v1.template.json', 'devcontrol-role.v2.template.json')");
    expect(script).toContain('failures.extend(not_action_cases(Path(work), clean))');
    // Today's templates and policies carry no NotAction at all.
    const templates = fs.readdirSync(path.join(REPO, 'lib', 'aws', 'cloudformation')).filter((f) => /^devcontrol-role\.v\d+\.template\.json$/.test(f));
    expect(templates).toEqual(expect.arrayContaining(['devcontrol-role.v1.template.json', 'devcontrol-role.v2.template.json']));
    const files = [...templates.map((f) => path.join('lib', 'aws', 'cloudformation', f)), 'lib/aws/customer-role-inline-policy.json', 'lib/aws/customer-role-co-policy.json', 'lib/aws/customer-role-deny-extras-policy.json'];
    expect(files.filter((f) => fs.readFileSync(path.join(REPO, f), 'utf8').includes('NotAction'))).toEqual([]);
  });

  it('compares action names through one normalization (Q5 ruling): matching, Deny-only, the allowlists, and no case-only duplicates', () => {
    expect(/def normalize_action\(name: str\) -> str:[\s\S]*?\n    return name\.lower\(\)\n/.test(script)).toBe(true);
    const wildcard = /def wildcard_match[\s\S]*?\n\n\n/.exec(script)![0];
    expect(wildcard).toContain('for c in normalize_action(pattern))');
    expect(wildcard).toContain('re.fullmatch(body, normalize_action(action), re.S)');
    expect(wildcard).not.toMatch(/re\.I/);
    expect(/def deny_only[\s\S]*?\n\n\n/.exec(script)![0].match(/names_action\(s\.get\('Action', \[\]\), action\)/g)).toHaveLength(2);
    expect(/def explained_parliament[\s\S]*?\n\n\n/.exec(script)![0]).not.toMatch(/action in ALLOWED_/);
    expect(script).toContain("duplicates = case_duplicates(names)");
    // Every other .lower() in the script goes through normalize_action.
    expect(script.match(/\.lower\(\)/g)).toHaveLength(1);
  });

  it('allow-lists, for Parliament only, exactly the eleven DevControlDenyExtras names the pinned Parliament cannot validate, each Deny-only (Q2 ruling)', () => {
    const allowed = tupleIn('ALLOWED_UNKNOWN_DENY_EXTRAS');
    // The three access-analyzer:Check* names are in Parliament's data; the lint derives this set from it on every run.
    expect(allowed).toEqual(APPROVED_DENY_EXTRAS.filter((a) => !a.startsWith('access-analyzer:')));
    expect(allowed).toHaveLength(11);
    // Deny-only: in DevControlDenyExtras's Deny, in no Allow of any inline policy.
    expect(allowed.filter((a) => !denyExtrasStatements().some((s) => s.Effect === 'Deny' && s.Action.some((d) => normalizeActionName(d) === normalizeActionName(a))))).toEqual([]);
    const allows = [...inlineStatements(), ...coStatements(), ...denyExtrasStatements()].filter((s) => s.Effect === 'Allow').flatMap((s) => s.Action);
    expect(denyNamesInAllows(allowed, allows)).toEqual([]);
    // The file is linted, the extra allowance is Parliament's only.
    expect(script).toMatch(/POLICY_FILES = \[[^\]]*'customer-role-deny-extras-policy\.json',?\s*\]/);
    expect(script).toContain("if finding.get('issue') in ('UNKNOWN_ACTION', 'UNKNOWN_PREFIX') and names_action(list(ALLOWED_UNKNOWN_DENY_EXTRAS), action):");
    expect(/def explained_cfn[\s\S]*?\n\n\n/.exec(script)![0]).not.toContain('ALLOWED_UNKNOWN_DENY_EXTRAS');
    // Every lint run derives the set from Parliament's own action data, at the pinned version, and fails on any difference.
    expect(script).toContain("derived = parliament_cannot_validate(parliament_action_data(parliament), DENY_EXTRAS_ACTIONS)");
    expect(script).toContain("for desc in allowlist_mismatches(ALLOWED_UNKNOWN_DENY_EXTRAS, derived):");
    expect(script).toContain("data = Path(found['origin']).parent / 'iam_definition.json'");
    expect(script).toContain("pinned = pinned_version('parliament')");
    // Its self-test: a 15th unknown Deny fails in both tools; widening with a known name fails; a finding on a known name is reported.
    expect(script).toContain("'a 15th unknown DevControlDenyExtras Deny', 'aidevops:DescribeMadeUpSupportLevel',");
    expect(script).toMatch(/label, action, mutate = DENY_EXTRAS_UNKNOWN_CASE[\s\S]*?ok = tools == \{'cfn-lint', 'parliament'\}/);
    expect(script).toContain('failures.extend(widening_cases(base))');
    expect(script).toContain("failures.extend(known_name_finding_case(Path(work) / 'bin-known'))");
    expect(script).toContain('KNOWN_TO_PARLIAMENT = tuple(n for n in DENY_EXTRAS_ACTIONS if n not in ALLOWED_UNKNOWN_DENY_EXTRAS)');
    // Both cases take the known names from Parliament's data, so a widened allowlist cannot empty them.
    expect(script.match(/^    known = known_to_parliament\(\)$/gm)).toHaveLength(2);
  });

  it('every requirement is pinned by version and SHA-256', () => {
    const entries = requirements.replace(/\\\n/g, ' ').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries.filter((e) => !/^[A-Za-z0-9._-]+==[^\s]+( +--hash=sha256:[0-9a-f]{64})+$/.test(e))).toEqual([]);
    expect(entries.map((e) => e.split('==')[0].toLowerCase())).toEqual(expect.arrayContaining(['cfn-lint', 'parliament']));
  });

  it('pins setuptools below 81: parliament imports pkg_resources, Python 3.12+ venvs lack setuptools, 82 removed it', () => {
    const entries = requirements.replace(/\\\n/g, ' ').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const pin = entries.map((e) => /^setuptools==(\d+)\.\S*\s/i.exec(e)).filter(Boolean);
    expect(pin).toHaveLength(1);
    expect(Number(pin[0]![1])).toBeLessThan(81);
  });

  it('fails closed when a tool did not run, and its self-test proves it with stand-in tools', () => {
    // CI (Dec 5): parliament could not import pkg_resources, exited 1 with no output, and was read as 0 findings.
    expect(script).not.toMatch(/stdout or '\[\]'/);
    expect(script).not.toMatch(/returncode not in \(0, 1\)/);
    expect(script).toContain("if 'Traceback (most recent call last)' in (run.stderr or ''):");
    expect(script).toContain('if run.returncode != (1 if findings else 0):');
    expect(script).toContain('if run.returncode != expected:');
    expect(script).toMatch(/\n {8}canaries\(cfn_lint, parliament, work\)\n/);
    const cases = /TOOL_FAILURE_CASES = \[([\s\S]*?)\n\]/.exec(script);
    expect(cases).toBeTruthy();
    const rows = [...cases![1].matchAll(/\('([^']+)', '(cfn-lint|parliament)', (\w+), '([^']+)'\)/g)].map((m) => [m[2], m[3], m[4]]);
    expect(rows).toEqual(expect.arrayContaining([
      ['parliament', 'FAKE_CANNOT_IMPORT', 'ModuleNotFoundError'],
      ['parliament', 'FAKE_IMPORTS_LATE', 'ModuleNotFoundError'],
      ['cfn-lint', 'FAKE_IMPORTS_LATE', 'ModuleNotFoundError'],
      ['parliament', 'FAKE_SILENT', 'canary'],
      ['cfn-lint', 'FAKE_SILENT', 'no output'],
      ['parliament', 'None', 'not on PATH'],
    ]));
    expect(script).toMatch(/for i, \(label, name, source, reason\) in enumerate\(TOOL_FAILURE_CASES\):/);
    expect(script).toContain("ok = run.returncode == 2 and f'{name} ' in err and reason in err");
  });

  it('CI installs the linters by hash, wheels only, and runs the lint and its self-test', () => {
    const lintJob = /\n  lint:\n[\s\S]*?(?=\n  \S)/.exec(ci)![0];
    expect(lintJob).toContain('pip" install --disable-pip-version-check --quiet --require-hashes --only-binary=:all: -r scripts/policy-lint-requirements.txt');
    expect(lintJob).toMatch(/python3 scripts\/lint-customer-role-policies\.py\n/);
    expect(lintJob).toContain('python3 scripts/lint-customer-role-policies.py --self-test');
    expect(lintJob).not.toMatch(/lint-customer-role-policies\.py[^\n]*\|\| true/);
  });

  it('the CI step that runs the lint and its self-test is blocking: no continue-on-error, no if:', () => {
    const lintJob = /\n  lint:\n[\s\S]*?(?=\n  \S)/.exec(ci)![0];
    // Each list item under the job's steps starts at "      - "; keys may come in any order (e.g. "- if:" before name).
    const steps = lintJob.split(/\n(?= {6}- )/).filter((s) => s.startsWith('      - '));
    const lintSteps = steps.filter((s) => s.includes('lint-customer-role-policies.py'));
    expect(lintSteps).toHaveLength(1);
    const step = lintSteps[0];
    expect(step).toContain('python3 scripts/lint-customer-role-policies.py --self-test');
    expect(step).not.toMatch(/^\s*(?:-\s+)?["']?continue-on-error["']?\s*:/m);
    expect(step).not.toMatch(/^\s*(?:-\s+)?["']?if["']?\s*:/m);
  });
});

describe('customer role: scanner and evaluator self-checks', () => {
  it('finds aliased commands and paginators, ignores comments and type uses', () => {
    const { uses, unmodeled } = scanSource('x.ts', [
      "import { DescribeTagsCommand as ELBTags, DescribeLoadBalancersCommand } from '@aws-sdk/client-elastic-load-balancing-v2';",
      "import { paginateDescribeVolumeStatus } from '@aws-sdk/client-ec2';",
      '// new DescribeLoadBalancersCommand({})',
      'type T = DescribeLoadBalancersCommand;',
      'const a = new ELBTags({});',
      'for await (const p of paginateDescribeVolumeStatus({ client }, {})) {}',
      "await s3.send(new (await import('@aws-sdk/client-s3')).ListBucketsCommand({}));",
    ].join('\n'));
    expect(unmodeled).toEqual([]);
    expect(uses).toEqual([
      { key: 'client-elastic-load-balancing-v2:DescribeTagsCommand', site: 'x.ts:5' },
      { key: 'client-ec2:paginateDescribeVolumeStatus', site: 'x.ts:6' },
      { key: 'client-s3:ListBucketsCommand', site: 'x.ts:7' },
    ]);
  });

  it('reports SDK access it does not model', () => {
    const { unmodeled } = scanSource('y.ts', [
      "import * as ec2 from '@aws-sdk/client-ec2';",
      "import { Upload } from '@aws-sdk/lib-storage';",
      "import { GetObjectCommand } from '@aws-sdk/client-s3';",
      'const C = GetObjectCommand;',
      "const s3 = require('@aws-sdk/client-s3');",
      "export { ListBucketsCommand } from '@aws-sdk/client-s3';",
      "const mod = await import('@aws-sdk/client-s3');",
    ].join('\n'));
    expect(unmodeled).toHaveLength(6);
  });

  it('reports an aggregated service class and the calls made on it', () => {
    const { uses, unmodeled } = scanSource('z.ts', [
      "import { Lambda, LambdaClient, NoSuchEntityException } from '@aws-sdk/client-lambda';",
      "import { Instance } from '@aws-sdk/client-ec2';",
      "const config = await new Lambda({}).getFunction({ FunctionName: 'f' });",
      'const lambda = new Lambda({});',
      "await lambda.getFunction({ FunctionName: 'g' });",
      'const client = new LambdaClient({});',
      'const shape: Instance = {};',
      'if (err instanceof NoSuchEntityException) {}',
    ].join('\n'));
    expect(uses).toEqual([]);
    expect(unmodeled).toEqual([
      'z.ts:3: new Lambda() constructs client-lambda:Lambda, which is neither a *Client nor a *Command',
      'z.ts:3: getFunction() called on a constructed Lambda',
      'z.ts:4: new Lambda() constructs client-lambda:Lambda, which is neither a *Client nor a *Command',
      'z.ts:5: getFunction() called on lambda, a constructed SDK object that is neither a client nor a command',
    ]);
  });

  it('matches IAM wildcards case-insensitively for actions and gives Deny precedence', () => {
    expect(wildcardMatch('ec2:Describe*', 'EC2:describeinstances', true)).toBe(true);
    expect([actionMatches('ec2:Describe*', 'EC2:describeinstances'), actionMatches('EC2:DESCRIBE*', 'ec2:DescribeInstances')]).toEqual([true, true]);
    expect(wildcardMatch('s3:GetBucket?cl', 's3:GetBucketAcl', true)).toBe(true);
    expect(wildcardMatch('s3:GetBucket?cl', 's3:GetBucketXXcl', true)).toBe(false);
    expect(wildcardMatch('arn:aws:x:*:1:view/*', 'arn:aws:x:r:1:VIEW/a', false)).toBe(false);
    const stmts = modeledStatements('t', {
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: '*', Resource: '*' },
        { Effect: 'Deny', Action: 's3:List*', Resource: '*' },
      ],
    });
    expect(evaluate(stmts, 's3:ListBucket', '*')).toBe('explicitDeny');
    expect(evaluate(stmts, 's3:GetBucketAcl', '*')).toBe('allowed');
    expect(evaluate([], 's3:GetBucketAcl', '*')).toBe('implicitDeny');
  });

  it.each(['NotAction', 'NotResource', 'Condition', 'Principal', 'NotPrincipal'])('fails closed on %s', (key) => {
    const doc = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'ec2:Describe*', Resource: '*', [key]: {} }] };
    expect(() => modeledStatements('t', doc)).toThrow(/unmodeled key/);
  });
});
