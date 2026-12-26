/**
 * The EC2 rightsizing rule (C4b): the one place its source, scope, exclusions
 * and pricing outcome live. Founder rulings J-1..J-11 (c4a-stage-a.md,
 * Addendum 1), the provider decision (Decision 1) and the C4 validation plan
 * (Addendum 2) are binding.
 *
 * Source (Decision 1): AWS Compute Optimizer is the only source. DevControl has
 * no sizing algorithm of its own and no CPU/network fallback: no AWS evidence,
 * no recommendation, said honestly.
 *
 * A finding needs ALL of these:
 *   - AWS's finding is OVER_PROVISIONED (the live API's spelling, runbook-confirmed),
 *     decided before any savings field is read. UNDER_PROVISIONED (a cost increase,
 *     J-3) and OPTIMIZED give no finding, even when AWS attached a saving to an
 *     option (a real UNDER_PROVISIONED instance had one);
 *   - no value DevControl does not recognise anywhere in the recommendation
 *     (finding, reason code, platform difference, state, source type, currency,
 *     ...): an unknown value skips the whole finding and the instance is counted
 *     as couldn't check (J-9). It is never read as Optimized or as "no
 *     recommendation";
 *   - the instance is running in this scan's own listing, in the scan's account
 *     and home region, and AWS's current type is the listed type;
 *   - it is not a Spot instance, not stopped, not an Auto Scaling group member
 *     (J-2; members are counted until the ASG runbook decides), and not idle:
 *     idle wins (`precedence`), decided before anything is persisted;
 *   - exactly one rank-1 option with a valid instance type and risk.
 *
 * Idle (C4b-on ON-5; founder decision B3): one finding per instance. DevControl's own
 * low-activity finding (ec2_idle) comes first and carries AWS's signal beside it; then an
 * instance only AWS reports idle, a finding of its own (ISSUE_EC2_AWS_IDLE) even when AWS
 * calls its size OPTIMIZED, when it is in an Auto Scaling group, or when DevControl's check
 * disagrees or couldn't run; then over-provisioned. An instance AWS lists under the idle
 * read's errors is couldn't check (FD-D: provisional, until G17 shows what AWS lists there).
 * The figures of an instance's signals are never added together.
 *
 * Pricing (J-1, P4): DevControl's estimate would be the exact regional
 * list-price difference between the current and the recommended type, and only
 * when every price dimension (region, operating system, tenancy, running) is
 * known. No regional EC2 instance price source is approved in this codebase
 * (EC2_MONTHLY_LIST_PRICES is a us-east-1 table with a $50 default and must not
 * be reused), so every finding reads "No DevControl estimate". AWS's own savings
 * figures are kept as separate, labelled evidence ("AWS Compute Optimizer
 * estimate"), never as DevControl's figure and never as confirmed savings.
 *
 * EC2_RIGHTSIZING_RULE is copied verbatim into every finding it produces
 * (metadata.rule). Any change to it must bump `version`.
 *
 * Pure data and one pure gate: no AWS calls, no database.
 */

import { getOptimizationRules } from './optimization-rules';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/**
 * Regions with no Compute Optimizer endpoint (Stage A §C.3, AWS endpoint list as
 * of 2026-11-25). A home region here is "not available in this region": no call
 * is made, and it is never reported as "no recommendations".
 */
export const COMPUTE_OPTIMIZER_UNAVAILABLE_REGIONS: readonly string[] = Object.freeze([
  'ap-east-2',
  'ap-southeast-5',
  'ap-southeast-6',
  'ap-southeast-7',
  'ca-west-1',
  'mx-central-1',
]);

export const EC2_RIGHTSIZING_RULE = deepFreeze({
  id: 'ec2_rightsizing',
  version: 3,
  source: {
    provider: 'aws_compute_optimizer',
    calls: ['compute-optimizer:GetEnrollmentStatus', 'compute-optimizer:GetEC2InstanceRecommendations', 'compute-optimizer:GetIdleRecommendations'],
    never_called: ['compute-optimizer:UpdateEnrollmentStatus', 'compute-optimizer:PutRecommendationPreferences'],
    fallback: 'none',
    scope: 'home_region',
  },
  finding: {
    actionable: 'OVER_PROVISIONED',
    no_finding: ['UNDER_PROVISIONED', 'OPTIMIZED'],
    classified_before_savings: true,
    on_unrecognised_value: 'skip_finding_count_couldnt_check',
    option: 'rank_1_only',
  },
  exclusions: ['spot', 'stopped', 'auto_scaling_group_member'],
  precedence: ['ec2_idle', 'aws_idle', 'over_provisioned'],
  idle: {
    actionable: 'Idle',
    auto_scaling_group_member: 'included',
    on_unrecognised_value: 'couldnt_check',
    on_resource_error: 'couldnt_check',
  },
  pricing: {
    devcontrol_estimate: 'exact_regional_list_price_difference',
    required_dimensions: ['region', 'operating_system', 'tenancy', 'running'],
    price_source: null,
    missing: 'no_devcontrol_estimate',
    aws_figures: 'separate_labelled_evidence',
    aws_figure_order: ['after_discounts', 'on_demand'],
  },
  disclosure: 'reserved_instances_and_savings_plans_may_change_actual_savings',
} as const);

export type Ec2RightsizingRule = typeof EC2_RIGHTSIZING_RULE;

/**
 * THE gate for EC2 rightsizing (C4b review B-1): the one source of truth for
 * whether DevControl may call AWS Compute Optimizer at all. It is on only while
 * the catalog rule `ec2_rightsizing` is 'implemented'. The rule stays 'planned'
 * until C4b-on (switching rightsizing on and showing the finding) flips it; Compute
 * Optimizer PR-2 is plumbing only and leaves it planned (D1). Today it is off and:
 *   - the scan's detector does not run (CostOptimizationService.rightsizingEnabled);
 *   - the post-connect permission check (Connect and Check again) builds no
 *     Compute Optimizer client and makes no Compute Optimizer call
 *     (connect-permission-check.ts runPermissionCheck / probeClientsFor);
 *   - the scan's client factory builds no Compute Optimizer client
 *     (aws-client-factory.service.ts buildClients, PR-2 RC-N1).
 * Once on, only a v2-ready role is called (PR-2, computeOptimizerCallDecision), so a
 * v1 role never leaves an AccessDenied in the customer's CloudTrail. Tests switch it
 * on through those seams, never through config, a flag or the environment (D6), so
 * production cannot turn it on by accident.
 */
export function isEc2RightsizingEnabled(): boolean {
  return getOptimizationRules().some((rule) => rule.id === EC2_RIGHTSIZING_RULE.id && rule.status === 'implemented');
}
