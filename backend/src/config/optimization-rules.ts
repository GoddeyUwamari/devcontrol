/**
 * Optimization Rule Registry.
 *
 * Single source of truth for what Cost Optimization can and cannot check
 * today. Every rule here is either:
 *
 *   - 'implemented': a real analyzer runs for it (see
 *     services/cost-optimization.service.ts) and it can produce real
 *     cost_recommendations rows. Its `issue` field is the exact, canonical
 *     `cost_recommendations.issue` string that detector emits/reconciles
 *     against (see CostRecommendationsRepository.reconcileActiveRecommendations()
 *     and replaceReservedInstanceRecommendations()).
 *   - 'planned': registered for product-roadmap/UI purposes only. No
 *     analyzer exists yet, no AWS calls are made for it, and it must never
 *     produce a cost_recommendations row. It intentionally has no `issue`
 *     field -- there is no canonical identity to reconcile against yet.
 *
 * Resource *discovery* (backend/src/services/awsResourceDiscovery.ts,
 * aws_resources table) covers more AWS services than this registry
 * *optimizes* -- discovering an S3 bucket or a DynamoDB table is not the same
 * as having a savings analyzer for it. Do not infer optimization coverage
 * from discovery coverage.
 *
 * This module is pure data + accessors. It performs no AWS calls and no DB
 * queries, so it is safe to import from both the analysis service and the
 * read-only API surface the frontend's rule catalog consumes.
 */

import { CLOUDWATCH_LOGS_UNUSED_FLOOR_GB } from './cloudwatch-logs-size';

export type OptimizationRuleStatus = 'implemented' | 'planned';

export interface OptimizationRule {
  /** Stable, machine-readable identifier. Never reuse or repurpose once shipped. */
  id: string;
  /** One of OPTIMIZATION_RULE_SERVICES: a rule on a service with no display name doesn't compile. */
  service: OptimizationRuleService;
  name: string;
  detail: string;
  status: OptimizationRuleStatus;
  /**
   * The canonical cost_recommendations.issue string this rule's detector
   * writes. Present if and only if status === 'implemented'.
   */
  issue?: string;
}

// Canonical issue identities for the analyzers that exist today. Both
// cost-optimization.service.ts (the producer) and
// cost-recommendations.repository.ts / cost-recommendations.controller.ts /
// awsResourceDiscovery.ts (the consumers of that identity for occurrence
// lifecycle and re-analysis) import these instead of repeating the literal
// strings, so the two sides can never silently drift apart.
export const ISSUE_EC2_IDLE_INSTANCE = 'Idle Instance';
export const ISSUE_RDS_OVERSIZED_INSTANCE = 'Oversized Instance';
export const ISSUE_EC2_UNUSED_ELASTIC_IP = 'Unused Elastic IP';
export const ISSUE_EC2_RESERVED_INSTANCE_OPPORTUNITY = 'Reserved Instance Opportunity';
export const ISSUE_EBS_UNATTACHED_VOLUME = 'Unattached EBS Volume';
export const ISSUE_EBS_GP2_TO_GP3 = 'gp2 to gp3 Migration Opportunity';
export const ISSUE_EC2_OLD_GENERATION_INSTANCE = 'Old-Generation Instance';
export const ISSUE_S3_LIFECYCLE_OPTIMIZATION = 'S3 Lifecycle Optimization';
export const ISSUE_LAMBDA_LOW_USAGE = 'Low-Usage Lambda Function';
export const ISSUE_DYNAMODB_CAPACITY = 'DynamoDB Capacity Review Opportunity';
export const ISSUE_DYNAMODB_ON_DEMAND_VS_PROVISIONED = 'DynamoDB Capacity Mode Comparison';
// C1. Distinct from ISSUE_RDS_OVERSIZED_INSTANCE (the retired rds_rightsizing
// identity), so retired rows and idle findings never share an identity.
export const ISSUE_RDS_IDLE_INSTANCE = 'Idle RDS Instance';
export const ISSUE_EBS_OLD_SNAPSHOT = 'Old EBS Snapshot';
// C2. Its own identity: nat_gateway_data_processing (planned) is a different check.
export const ISSUE_NAT_GATEWAY_IDLE = 'Idle NAT Gateway';
// C3a (Rule B). The planned cloudwatch_unused_logs id is promoted (founder ruling D2).
export const ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED = 'Unused Log Group';
// C3b (Rule A). The planned cloudwatch_log_retention id is promoted (founder ruling D2).
export const ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION = 'Log Group With No Retention Limit';
// C4b. The identity the ec2_rightsizing detector will write. The catalog rule
// stays 'planned' (no `issue` on it) until C4b-on (switching rightsizing on) flips
// it; publishing role contract v2 does not (Option B, Dec 9), nor does Compute
// Optimizer PR-2 (plumbing only, D1); while it is planned
// the detector does not run (rightsizingEnabled()
// in cost-optimization.service.ts), so no row carries this identity yet.
export const ISSUE_EC2_RIGHTSIZING = 'EC2 Rightsizing';
// C4b-on: an instance only AWS reports idle. The EC2 rightsizing rule's second finding: hidden
// with it from plans without EC2 rightsizing (cost-finding-visibility.ts), written with it only
// while the gate is on, and part of its check (checkIssueFor).
export const ISSUE_EC2_AWS_IDLE = 'Idle instance, reported by AWS';

/** The issue a run records `issue`'s check under: its own, except the AWS-only idle finding, which is part of the EC2 rightsizing check. */
export function checkIssueFor(issue: string): string {
  return issue === ISSUE_EC2_AWS_IDLE ? ISSUE_EC2_RIGHTSIZING : issue;
}
// EKS extended support (Stage A: ecs-eks/eks-extended-support-stage-a.md). A new
// id; eks_capacity and eks_underutilized_nodes stay planned.
export const ISSUE_EKS_EXTENDED_SUPPORT = 'EKS Extended Support';

/** Display/grouping order used by the UI's service coverage list. */
export const OPTIMIZATION_RULE_SERVICES = [
  'EC2',
  'EBS',
  'RDS',
  'S3',
  'Lambda',
  'DynamoDB',
  'NAT Gateway',
  'ECS',
  'EKS',
  'CloudWatch',
  'Redshift',
  'Aurora',
] as const;

export type OptimizationRuleService = (typeof OPTIMIZATION_RULE_SERVICES)[number];

/**
 * How each service is named to users (the Coverage card, How DevControl checks,
 * the scan result banner). Every service in OPTIMIZATION_RULE_SERVICES must
 * have one: the Record type makes a missing name a compile error, and
 * optimization-rules.test.ts checks it at run time too.
 */
export const OPTIMIZATION_RULE_SERVICE_DISPLAY_NAMES: Record<OptimizationRuleService, string> = {
  EC2: 'EC2',
  EBS: 'EBS',
  RDS: 'RDS',
  S3: 'S3',
  Lambda: 'Lambda',
  DynamoDB: 'DynamoDB',
  'NAT Gateway': 'NAT Gateway',
  ECS: 'ECS',
  EKS: 'EKS',
  CloudWatch: 'CloudWatch',
  Redshift: 'Redshift',
  Aurora: 'Aurora',
};

/** A service's display name; throws for a service with none, so a missing name can never render blank. */
export function serviceDisplayName(service: string): string {
  const name = (OPTIMIZATION_RULE_SERVICE_DISPLAY_NAMES as Record<string, string | undefined>)[service];
  if (!name) throw new Error(`Optimization rule service "${service}" has no display name`);
  return name;
}

export const OPTIMIZATION_RULES: OptimizationRule[] = [
  // ── EC2 ──────────────────────────────────────────────────────────────
  {
    id: 'ec2_idle',
    service: 'EC2',
    name: 'Low-activity EC2 instances',
    detail: 'CPU below 10% and network below 5 MB every day for 30 days, and not behind a load balancer or in an Auto Scaling group',
    status: 'implemented',
    issue: ISSUE_EC2_IDLE_INSTANCE,
  },
  {
    id: 'ec2_unused_elastic_ip',
    service: 'EC2',
    name: 'Unused Elastic IPs',
    detail: 'Allocated IPs not attached to a running instance',
    status: 'implemented',
    issue: ISSUE_EC2_UNUSED_ELASTIC_IP,
  },
  {
    id: 'ec2_reserved_instances',
    service: 'EC2',
    name: 'Reserved Instance opportunities',
    detail: 'On-demand instances that could shift to Reserved pricing',
    status: 'implemented',
    issue: ISSUE_EC2_RESERVED_INSTANCE_OPPORTUNITY,
  },
  {
    id: 'ec2_rightsizing',
    service: 'EC2',
    name: 'EC2 rightsizing',
    detail: 'Instances sized larger than their observed CPU/memory usage requires',
    status: 'planned',
  },
  {
    id: 'ec2_old_generation',
    service: 'EC2',
    name: 'Old-generation instances',
    detail: 'Instance families superseded by newer, cheaper generations',
    status: 'planned',
  },
  {
    id: 'ec2_graviton',
    service: 'EC2',
    name: 'Graviton migration',
    detail: 'Workloads eligible for lower-cost Graviton (ARM) instance types',
    status: 'planned',
  },

  // ── EBS ──────────────────────────────────────────────────────────────
  {
    id: 'ebs_unattached',
    service: 'EBS',
    name: 'Unattached volumes',
    detail: 'Volumes not attached to any instance',
    status: 'implemented',
    issue: ISSUE_EBS_UNATTACHED_VOLUME,
  },
  {
    id: 'ebs_gp2_to_gp3',
    service: 'EBS',
    name: 'gp2 to gp3 migration',
    detail: 'gp2 volumes that would cost less on gp3 at equivalent performance',
    status: 'implemented',
    issue: ISSUE_EBS_GP2_TO_GP3,
  },
  {
    id: 'ebs_old_snapshots',
    service: 'EBS',
    name: 'Old EBS snapshots',
    detail: 'Your own snapshots older than 180 days that no registered AMI, AWS Backup plan or Data Lifecycle Manager policy uses; locked snapshots are excluded; savings shown as an upper bound',
    status: 'implemented',
    issue: ISSUE_EBS_OLD_SNAPSHOT,
  },
  {
    id: 'ebs_oversized',
    service: 'EBS',
    name: 'Oversized volumes',
    detail: 'Provisioned volume size far exceeding actual usage',
    status: 'planned',
  },

  // ── RDS ──────────────────────────────────────────────────────────────
  {
    id: 'rds_idle',
    service: 'RDS',
    name: 'Idle RDS instances',
    detail: "No client connections, CPU under 10% and read/write IOPS under 20 every hour for 30 days; Aurora, Multi-AZ DB cluster members, read replicas, RDS Custom and stopped databases are not checked; savings are instance hours at the region's list price, not storage or backups",
    status: 'implemented',
    issue: ISSUE_RDS_IDLE_INSTANCE,
  },
  {
    id: 'rds_rightsizing',
    service: 'RDS',
    name: 'Oversized RDS instances',
    // Retired: the former detector guessed from instance names and classes,
    // with no utilisation data. ISSUE_RDS_OVERSIZED_INSTANCE stays exported only
    // so a scan's empty observation clears legacy ACTIVE rows -- see
    // analyzeAllResources() in cost-optimization.service.ts.
    detail: 'Needs utilisation data (CPU, connections, memory); not evaluated',
    status: 'planned',
  },
  {
    id: 'rds_storage',
    service: 'RDS',
    name: 'Storage optimization',
    detail: 'Allocated storage far exceeding actual usage',
    status: 'planned',
  },
  {
    id: 'rds_reserved_instance',
    service: 'RDS',
    name: 'Reserved Instance opportunities',
    detail: 'On-demand databases that could shift to Reserved pricing',
    status: 'planned',
  },

  // ── S3 ───────────────────────────────────────────────────────────────
  {
    id: 's3_lifecycle',
    service: 'S3',
    name: 'Lifecycle optimization',
    detail: 'Buckets without lifecycle rules to transition or expire aging objects',
    status: 'implemented',
    issue: ISSUE_S3_LIFECYCLE_OPTIMIZATION,
  },
  {
    id: 's3_storage_class',
    service: 'S3',
    name: 'Storage-class optimization',
    detail: 'Objects sitting in a storage class costlier than their access pattern needs',
    status: 'planned',
  },
  {
    id: 's3_noncurrent_versions',
    service: 'S3',
    name: 'Old/noncurrent object versions',
    detail: 'Versioned buckets accumulating noncurrent versions with no expiration',
    status: 'planned',
  },

  // ── Lambda ───────────────────────────────────────────────────────────
  {
    id: 'lambda_memory',
    service: 'Lambda',
    name: 'Memory optimization',
    detail: 'Functions configured with more memory than their usage requires',
    status: 'planned',
  },
  {
    id: 'lambda_runtime',
    service: 'Lambda',
    name: 'Runtime optimization',
    detail: 'Functions on deprecated or costlier runtimes/architectures',
    status: 'planned',
  },
  {
    id: 'lambda_low_usage',
    service: 'Lambda',
    name: 'Low-value/infrequent functions',
    detail: 'Functions invoked rarely relative to their provisioned/idle cost',
    status: 'implemented',
    issue: ISSUE_LAMBDA_LOW_USAGE,
  },

  // ── DynamoDB ─────────────────────────────────────────────────────────
  {
    id: 'dynamodb_capacity',
    service: 'DynamoDB',
    name: 'Capacity/utilization optimization',
    detail: 'Provisioned read/write capacity far exceeding consumed capacity',
    status: 'implemented',
    issue: ISSUE_DYNAMODB_CAPACITY,
  },
  {
    id: 'dynamodb_capacity_mode',
    service: 'DynamoDB',
    name: 'On-demand vs provisioned capacity',
    detail: 'Evidence-based comparison of modeled provisioned vs. on-demand cost from a table’s observed 30-day workload; flags a mode-switch opportunity only when the cost advantage, utilization, and workload-shape evidence together clear DevControl’s confidence policy',
    status: 'implemented',
    issue: ISSUE_DYNAMODB_ON_DEMAND_VS_PROVISIONED,
  },

  // ── NAT Gateway ──────────────────────────────────────────────────────
  {
    id: 'nat_gateway_idle',
    service: 'NAT Gateway',
    name: 'Idle NAT gateways',
    detail: 'No connections and no traffic in either direction in any hour for 32 days; regional NAT gateways are not checked; savings estimated at the regional hourly list price',
    status: 'implemented',
    issue: ISSUE_NAT_GATEWAY_IDLE,
  },
  {
    id: 'nat_gateway_data_processing',
    service: 'NAT Gateway',
    name: 'Unnecessary data processing',
    detail: 'NAT Gateway data-processing charges reducible via VPC endpoints or routing changes',
    status: 'planned',
  },

  // ── ECS ──────────────────────────────────────────────────────────────
  {
    id: 'ecs_rightsizing',
    service: 'ECS',
    name: 'Service/task rightsizing',
    detail: 'Task definitions provisioned above observed CPU/memory usage',
    status: 'planned',
  },
  {
    id: 'ecs_capacity',
    service: 'ECS',
    name: 'Capacity optimization',
    detail: 'Cluster capacity provisioned above sustained service demand',
    status: 'planned',
  },

  // ── EKS ──────────────────────────────────────────────────────────────
  {
    id: 'eks_extended_support',
    service: 'EKS',
    name: 'EKS extended support',
    // Approved copy (Stage A §9, founder ruling Q7).
    detail: 'Clusters whose Kubernetes version AWS lists as in extended support and whose upgrade policy allows it; Outposts local clusters are not checked; savings estimated at the regional extended-support hourly list price',
    status: 'implemented',
    issue: ISSUE_EKS_EXTENDED_SUPPORT,
  },
  {
    id: 'eks_capacity',
    service: 'EKS',
    name: 'Node/pod capacity optimization',
    detail: 'Node group capacity provisioned above scheduled pod requests',
    status: 'planned',
  },
  {
    id: 'eks_underutilized_nodes',
    service: 'EKS',
    name: 'Underutilized nodes',
    detail: 'Nodes running with sustained low CPU/memory utilization',
    status: 'planned',
  },

  // ── CloudWatch ───────────────────────────────────────────────────────
  {
    id: 'cloudwatch_unused_logs',
    service: 'CloudWatch',
    name: 'Unused log groups',
    // Approved copy (c3-stage-a.md §A1.5); the floor is the shared conversion's display (ruling D9). No dollar amount.
    detail: `No new log events for 90 days, confirmed by the newest log stream, in a log group at least 90 days old that stores about ${CLOUDWATCH_LOGS_UNUSED_FLOOR_GB} GB or more; no dollar estimate`,
    status: 'implemented',
    issue: ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED,
  },
  {
    id: 'cloudwatch_log_retention',
    service: 'CloudWatch',
    name: 'Log groups kept forever',
    // Approved copy (c3b-plan.md §9 S4/S5, Dec 16; replaces the planned "Excessive log retention" row, same id);
    // the floor is the shared conversion's display (ruling D9). No dollar amount.
    detail: `Log groups set to never expire that store about ${CLOUDWATCH_LOGS_UNUSED_FLOOR_GB} GB or more; no dollar estimate, because the retention you need is yours to decide`,
    status: 'implemented',
    issue: ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION,
  },

  // ── Redshift ─────────────────────────────────────────────────────────
  {
    id: 'redshift_rightsizing',
    service: 'Redshift',
    name: 'Cluster rightsizing',
    detail: 'Clusters provisioned above observed query/storage load',
    status: 'planned',
  },
  {
    id: 'redshift_idle',
    service: 'Redshift',
    name: 'Idle cluster detection',
    detail: 'Clusters with negligible query activity',
    status: 'planned',
  },

  // ── Aurora ───────────────────────────────────────────────────────────
  {
    id: 'aurora_rightsizing',
    service: 'Aurora',
    name: 'Instance/storage rightsizing',
    detail: 'Instances or storage provisioned above observed usage',
    status: 'planned',
  },
  {
    id: 'aurora_idle',
    service: 'Aurora',
    name: 'Idle Aurora resources',
    detail: 'Clusters/instances with negligible connection or query activity',
    status: 'planned',
  },
];

export function getOptimizationRules(): OptimizationRule[] {
  return OPTIMIZATION_RULES;
}

export function getImplementedOptimizationRules(): OptimizationRule[] {
  return OPTIMIZATION_RULES.filter((rule) => rule.status === 'implemented');
}

export interface OptimizationRuleServiceCoverage {
  service: string;
  /** OPTIMIZATION_RULE_SERVICE_DISPLAY_NAMES[service]. */
  displayName: string;
  implementedCount: number;
  plannedCount: number;
  totalCount: number;
}

export interface OptimizationRuleSummary {
  totalRules: number;
  implementedCount: number;
  plannedCount: number;
  services: OptimizationRuleServiceCoverage[];
}

/**
 * Aggregate counts for the UI's "Implemented / Coverage / Planned" split.
 * Deliberately does not hardcode "30" anywhere -- these numbers are derived
 * from OPTIMIZATION_RULES so they can never drift from what's actually
 * registered (see optimization-rules.test.ts for the guard that keeps the
 * registry itself matching the product-approved rule set). `rules`: the catalog the
 * caller serves, when it is not the whole registry (visibleOptimizationRules).
 */
export function getOptimizationRuleSummary(rules: readonly OptimizationRule[] = OPTIMIZATION_RULES): OptimizationRuleSummary {
  const implementedCount = rules.filter((r) => r.status === 'implemented').length;
  const plannedCount = rules.length - implementedCount;

  const services = OPTIMIZATION_RULE_SERVICES.map((service) => {
    const rulesForService = rules.filter((r) => r.service === service);
    return {
      service,
      displayName: serviceDisplayName(service),
      implementedCount: rulesForService.filter((r) => r.status === 'implemented').length,
      plannedCount: rulesForService.filter((r) => r.status === 'planned').length,
      totalCount: rulesForService.length,
    };
  });

  return {
    totalRules: rules.length,
    implementedCount,
    plannedCount,
    services,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Enterprise Workstream 3B: configurable-parameter definitions.
//
// This is product-defined default/metadata for the two rules 3B makes
// customer-tunable -- NOT a second registry. It lives here, next to
// OPTIMIZATION_RULES, for the same reason that array does: static,
// AWS-call-free, DB-query-free data that both the analysis service and the
// read-only API surface can import.
//
// organization_optimization_rule_configs (see its migration,
// 202609122100_create_organization_optimization_rule_configs.sql) stores
// only an organization's *override* of these defaults -- this table remains
// the single source of truth for which (ruleId, parameterId) pairs exist,
// their type, bounds, and unit. The database's CHECK constraints mirror
// these numbers by hand for defense-in-depth; they are not an independent
// second opinion that could disagree with this table, and must be updated
// together with it.
//
// As of this commit (3B Phase C), nothing in cost-optimization.service.ts
// reads from this table or organization_optimization_rule_configs yet --
// detector wiring is Phase D, explicitly deferred.
// ─────────────────────────────────────────────────────────────────────────

export type OptimizationRuleParameterType = 'number' | 'integer';

export interface OptimizationRuleParameterDefinition {
  /** Must match an id in OPTIMIZATION_RULES. */
  ruleId: string;
  parameterId: string;
  type: OptimizationRuleParameterType;
  default: number;
  min: number;
  max: number;
  /** Display/provenance only -- never parsed or interpreted by a detector. */
  unit: string;
}

// ec2_idle/cpu_threshold_percent (an average-CPU threshold, 1-20%) was
// configurable until false-positives PR 2b. The low-activity rule that
// replaced the CPU-only check uses fixed thresholds (config/low-activity-rule.ts),
// so it is no longer offered here: it is neither listed nor accepted on write.
// Organizations' stored ec2_idle rows in organization_optimization_rule_configs
// are kept as they are and are not read.

/**
 * The existing LAMBDA_LOW_USAGE_MAX_INVOCATIONS_30D constant (=10) has never
 * been bounded -- [0, 1000] is a NEW product constraint introduced by 3B.
 * Comparison semantics are unchanged: qualifies when observed invocations
 * over the existing 30-day evidence window (LAMBDA_USAGE_WINDOW_DAYS,
 * lambda-usage.util.ts) are less than or equal to this value.
 */
const LAMBDA_LOW_USAGE_MAX_INVOCATIONS_PARAMETER: OptimizationRuleParameterDefinition = {
  ruleId: 'lambda_low_usage',
  parameterId: 'max_invocations',
  type: 'integer',
  default: 10,
  min: 0,
  max: 1000,
  unit: 'invocations_per_30d',
};

export const OPTIMIZATION_RULE_PARAMETERS: OptimizationRuleParameterDefinition[] = [
  LAMBDA_LOW_USAGE_MAX_INVOCATIONS_PARAMETER,
];

export function getOptimizationRuleParameterDefinition(
  ruleId: string,
  parameterId: string
): OptimizationRuleParameterDefinition | undefined {
  return OPTIMIZATION_RULE_PARAMETERS.find((p) => p.ruleId === ruleId && p.parameterId === parameterId);
}
