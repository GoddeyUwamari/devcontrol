/**
 * C4b: the EC2 rightsizing rule's identity is pinned, like the other rules'
 * (eks-extended-support-rule-identity.test.ts). Every finding stores the rule
 * verbatim with rule_version, so changing the source calls, the scope, an
 * exclusion or the pricing outcome without bumping `version` would make old and
 * new findings claim the same rule. Add a pinned entry (never edit one) when the
 * rule changes. Version 1 (before C4b-on ON-4 added GetIdleRecommendations) is
 * not listed: the gate was off, so no finding was written with it.
 */
import { EC2_RIGHTSIZING_RULE } from '../ec2-rightsizing-rule';

const PINNED: Record<number, unknown> = {
  2: {
    id: 'ec2_rightsizing',
    version: 2,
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
    exclusions: ['spot', 'stopped', 'auto_scaling_group_member', 'ec2_idle_precedence', 'aws_idle'],
    pricing: {
      devcontrol_estimate: 'exact_regional_list_price_difference',
      required_dimensions: ['region', 'operating_system', 'tenancy', 'running'],
      price_source: null,
      missing: 'no_devcontrol_estimate',
      aws_figures: 'separate_labelled_evidence',
    },
    disclosure: 'reserved_instances_and_savings_plans_may_change_actual_savings',
  },
};

describe('EC2_RIGHTSIZING_RULE identity', () => {
  it('is version 2', () => {
    expect(EC2_RIGHTSIZING_RULE.version).toBe(2);
  });

  it('matches the pinned definition of its version exactly (bump the version on any change)', () => {
    const pinned = PINNED[EC2_RIGHTSIZING_RULE.version];
    expect(pinned).toBeDefined();
    expect(JSON.parse(JSON.stringify(EC2_RIGHTSIZING_RULE))).toEqual(pinned);
  });
});
