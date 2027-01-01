/**
 * The cost finding metadata contract (C4b-on ON-2; build plan §4): every top-level key of
 * cost_recommendations.metadata (and of the copy on cost_finding_detections), and which of
 * them a customer response may carry. The one place these names are written; the public
 * mapper (services/public-cost-finding.ts) serves a key only if it is listed here.
 *
 * An allow-list: a key that is not listed is dropped. The tests keep it complete, so no
 * existing field is ever lost: every key a detector writes must be listed
 * (cost-finding-metadata.test.ts reads them from the detectors' source).
 *
 * Top-level keys only: whatever a listed key holds is served as it is (except AWS's figures in
 * `ec2_rightsizing`, AWS_RIGHTSIZING_ESTIMATE_KEY below), and so is the row's
 * `description`. C4b-on must put no account id, and no figure only rule (d) may show, in either.
 *
 * Pure data, no imports.
 */

/** C4b-on: AWS's own idle verdict and figure for an instance. Served under §5 rule (d) only. */
export const AWS_IDLE_ESTIMATE_KEY = 'aws_idle_estimate';
/** C4b-on: AWS's over-provisioned evidence on a low-activity finding. Served under §5 rule (d) only. */
export const AWS_RIGHTSIZING_SIGNAL_KEY = 'aws_rightsizing_signal';
/** C4b-on: { aws_account_id, identity, fingerprint } (services/ec2-finding-family.ts), for matching on the server. NEVER served (FD-2). */
export const C4B_SERVER_IDENTITY_KEY = 'c4b_server_identity';
/** C4b-on: the default figure and basis an AWS figure replaced, for an exact restore. NEVER served (§14a). */
export const F1_DEFAULT_KEY = 'f1_default';
/** C4b-on: DevControl's own low-activity outcome for the instance. */
export const DEVCONTROL_LOW_ACTIVITY_KEY = 'devcontrol_low_activity';

/** Never in any response, email or AI payload, for any plan. */
export const SERVER_ONLY_METADATA_KEYS = [C4B_SERVER_IDENTITY_KEY, F1_DEFAULT_KEY] as const;

/**
 * Served only while the EC2 rightsizing gate is on, the organization's plan includes it, and
 * the row was made from the AWS account that is connected now (§5 rule d).
 */
export const AWS_ENRICHED_METADATA_KEYS = [AWS_IDLE_ESTIMATE_KEY, AWS_RIGHTSIZING_SIGNAL_KEY] as const;

/**
 * AWS's own monthly figures on an EC2 rightsizing finding, inside `ec2_rightsizing`. Served as the
 * keys above are (founder ruling on rule d, Dec 24 2026); the rest of `ec2_rightsizing` always is.
 */
export const EC2_RIGHTSIZING_KEY = 'ec2_rightsizing';
export const AWS_RIGHTSIZING_ESTIMATE_KEY = 'aws_compute_optimizer_estimate';

/** C4b-on's display-safe keys. (`ec2_rightsizing` is one too; a detector already writes it, so it is listed below.) */
export const C4B_DISPLAY_METADATA_KEYS = [DEVCONTROL_LOW_ACTIVITY_KEY] as const;

/** Every top-level key a detector writes today. */
export const DETECTOR_METADATA_KEYS = [
  'allocated_storage_gb',
  'allocation_id',
  'analysis_window_days',
  'autoscaling_state',
  'availability_zone',
  'avg_duration_ms',
  'billing_mode',
  'capacity_change_context',
  'cloudwatch_logs_no_retention',
  'cloudwatch_logs_unused',
  'configuration',
  'coverage_basis',
  'current_capacity_mode',
  'current_iops',
  'current_monthly_cost',
  'db_instance_arn',
  'db_instance_class',
  'dbi_resource_id',
  'ebs_old_snapshot',
  'ec2_rightsizing',
  'eks_extended_support',
  'enabled_rule_count',
  'encrypted',
  'engine',
  'engine_version',
  'gp3_included_baseline_iops',
  'gp3_included_baseline_throughput_mibps',
  'gsi_presence',
  'hours_per_month',
  'instance_ids',
  'instance_type',
  'invocations_30d',
  'license_model',
  'lifecycle_state',
  'low_activity',
  'memory_mb',
  'min_absolute_advantage_usd',
  'min_low_utilization_interval_percent',
  'min_percentage_advantage',
  'min_valid_intervals',
  'modeled_cost_difference',
  'modeled_on_demand_cost',
  'modeled_percentage_difference',
  'modeled_provisioned_cost',
  'multi_az',
  'nat_gateway_idle',
  'nominal_intervals',
  'on_outposts',
  'period_seconds',
  'price_deployment',
  'price_engine',
  'price_engine_label',
  'price_instance_class',
  'price_license_model',
  'price_per_gb_month',
  'price_per_hour',
  'price_published',
  'price_region',
  'price_source',
  'price_version',
  'pricing_assumptions',
  'proposed_monthly_cost',
  'provenance',
  'public_ip',
  'rds_idle',
  'read',
  'recommendation',
  'recommended_volume_type',
  'reference_utilization_threshold_percent',
  'replica_presence',
  'reserved_count',
  'rule',
  'rule_version',
  'running_count',
  'savings_basis',
  'savings_claim',
  'savings_note',
  'savings_unrounded_usd',
  'scenario_monthly_cost',
  'secondary_availability_zone',
  'severity_basis',
  'severity_cap',
  'size_gb',
  'standard_storage_gb',
  'storage_type',
  'table_age_days',
  'table_class',
  'uncovered_count',
  'usage_state',
  'utilization_reference_percent',
  'variability_min_percent_below_peak',
  'variability_peak_fraction',
  'volume_type',
  'write',
] as const;

/**
 * Keys an earlier version of a detector wrote and no detector writes now. Resolved, dismissed
 * and not-yet-rescanned rows still carry them, and they were always served, so they still are.
 */
export const RETIRED_DETECTOR_METADATA_KEYS = [
  'average_cpu',
  'cpu_evidence',
  'current_instance_class',
  'days_analyzed',
  'environment',
  'estimated_discount',
  'recommended_instance_class',
] as const;

/** Served on every row, for every plan. */
export const PUBLIC_METADATA_KEYS: ReadonlySet<string> = new Set<string>([
  ...DETECTOR_METADATA_KEYS,
  ...RETIRED_DETECTOR_METADATA_KEYS,
  ...C4B_DISPLAY_METADATA_KEYS,
]);
