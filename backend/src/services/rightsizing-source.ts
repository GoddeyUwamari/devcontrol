/**
 * The recommendation-source boundary for EC2 rightsizing (C4b, Stage A §I.1).
 *
 * A source reads one account's rightsizing evidence for one region and returns
 * it normalised: every AWS enum either one of the values DevControl knows or
 * 'unrecognized' (never coerced to a known value), money with its currency,
 * and no AWS message text. AWS Compute Optimizer is the first and only source
 * (Decision 1; compute-optimizer-ec2-source.ts). Cost Optimization Hub was
 * compared and not chosen (c4a-coh-comparison.md); it would sit behind this
 * same boundary.
 *
 * A source never decides a finding. ec2-rightsizing-evaluation.ts does, from
 * the normalised records and the scan's own inventory.
 */
import type { CheckFailureReason } from './cost-analysis-outcome';

export type Unrecognized = 'unrecognized';

/** AWS's finding for the instance (runbook-confirmed values only: OVER_PROVISIONED, UNDER_PROVISIONED, OPTIMIZED). */
export type RightsizingFinding = 'over_provisioned' | 'under_provisioned' | 'optimized';

export type RecordedInstanceState = 'pending' | 'running' | 'shutting-down' | 'terminated' | 'stopping' | 'stopped';

export type RecommendationSourceKind = 'ec2_instance' | 'auto_scaling_group' | 'other';

export type SavingsEstimationSource = 'PublicPricing' | 'CostExplorerRightsizing' | 'CostOptimizationHub';

export type PerformanceRiskLevel = 'VeryLow' | 'Low' | 'Medium' | 'High';

export type MigrationEffort = 'VeryLow' | 'Low' | 'Medium' | 'High';

/** A monthly amount AWS reported, with its currency. Never a coerced 0. */
export interface ReportedAmount {
  currency: 'USD' | 'CNY' | Unrecognized;
  value: number;
}

export interface RightsizingOption {
  rank: number | null;
  instanceType: string | null;
  /** AWS's predicted risk, 0 (always enough capacity) to 4. null when absent or not a finite number. */
  performanceRisk: number | null;
  migrationEffort: MigrationEffort | Unrecognized | null;
  /** Known platform differences; any value DevControl does not know is counted below, never dropped silently. */
  platformDifferences: string[];
  unrecognizedPlatformDifferences: number;
  /** AWS's estimate from On-Demand pricing; null when AWS sent none (never 0 for missing). */
  awsOnDemandMonthlySavings: ReportedAmount | null;
  /** AWS's estimate after the discounts it applied; null when AWS sent none. */
  awsAfterDiscountsMonthlySavings: ReportedAmount | null;
}

export interface RightsizingRecord {
  instanceArn: string | null;
  accountId: string | null;
  currentInstanceType: string | null;
  /** null when AWS sent no finding: treated like an unrecognised one (no invented classification). */
  finding: RightsizingFinding | Unrecognized | null;
  reasonCodes: string[];
  unrecognizedReasonCodes: number;
  instanceState: RecordedInstanceState | Unrecognized | null;
  idle: 'true' | 'false' | Unrecognized | null;
  sourceKinds: Array<RecommendationSourceKind | Unrecognized>;
  currentPerformanceRisk: PerformanceRiskLevel | Unrecognized | null;
  lookBackPeriodInDays: number | null;
  lastRefreshTimestamp: string | null;
  /** True only when AWS returned a Memory utilization metric (CloudWatch agent). */
  memoryAnalysed: boolean;
  savingsEstimationSource: SavingsEstimationSource | Unrecognized | null;
  options: RightsizingOption[];
}

/** AWS's idle finding for a resource (the three values AWS documents, for every resource type). */
export type IdleFinding = 'idle' | 'unattached' | 'unused';

/**
 * One idle recommendation for an EC2 instance (C4b-on ON-4). AWS sends no estimation source on these.
 * Read and returned only: nothing consumes it until ON-5.
 */
export interface IdleRecord {
  instanceArn: string | null;
  /** null when AWS sent no finding: never read as idle. */
  finding: IdleFinding | Unrecognized | null;
  /** AWS's monthly estimate at On-Demand rates, in the currency AWS sent; null when there is none or its currency is not known. */
  onDemand: ReportedAmount | null;
  /** The same after the discounts AWS applied. */
  afterDiscounts: ReportedAmount | null;
  /** Days of utilization AWS analysed. */
  lookBack: number | null;
  /** When AWS last generated the recommendation (ISO time). */
  lastRefresh: string | null;
}

/**
 * The account's enrollment as AWS reported it (Compute Optimizer PR-2, P2-D5 readiness):
 *   active            Active, and AWS last updated it 24 hours ago or more;
 *   active_not_ready  Active, but updated less than 24 hours ago ("AWS is still analysing":
 *                     DevControl's inference from lastUpdatedTimestamp, Stage A R-7).
 */
export type ActiveEnrollment = 'active' | 'active_not_ready';

/** What a source read for one account and region. */
export type RightsizingSourceRead =
  | {
      state: 'available';
      /** Absent on reads made before PR-2: read as 'active'. */
      enrollment?: ActiveEnrollment;
      records: RightsizingRecord[];
      /** Every idle EC2 instance AWS reported, read in full. Required: a failed or partial idle read is never an empty list (FD-3). */
      idleRecords: IdleRecord[];
      /** Per-resource errors AWS returned in a successful response: identifiers only, never AWS's message or code text. */
      resourceErrorIdentifiers: string[];
      /**
       * The same for the idle read (founder decision FD-C), kept apart: the evaluation acts on the EC2
       * list above, and AWS's documentation does not settle what an entry here means (G17). An
       * instance listed here is not known to be "not idle". Nothing consumes it until ON-5.
       */
      idleResourceErrorIdentifiers: string[];
    }
  /** AWS Compute Optimizer isn't enabled for this account (Inactive, or OptInRequiredException). Never "no savings". */
  | { state: 'not_enrolled' }
  /** Enrollment is Pending: AWS is turning it on. */
  | { state: 'enrollment_pending' }
  /** AWS reports that turning it on failed. */
  | { state: 'enrollment_failed' }
  /** The region has no Compute Optimizer endpoint. No call was made. Never "no recommendations". */
  | { state: 'not_available_in_region' }
  /**
   * A known v1 role (the saved compare says contract 1 with both managed policies; PR-2, D3):
   * no call was made. Only this check is affected, never the connection. Never decided from an
   * AccessDenied (G-2, D7): that is couldnt_check.
   */
  | { state: 'update_connection' }
  /** The role is not v2-ready and not a known v1 role (PR-2, D2): no call was made. */
  | { state: 'not_capable' }
  /**
   * Anything else (J-6, fail closed): never "access denied" and never "update your connection".
   * `accessDenied` marks an AWS refusal by name (an SCP, a boundary or an explicit deny on a
   * v2-ready role, G-2), which DevControl holds apart (D5).
   */
  | { state: 'couldnt_check'; reason: Exclude<CheckFailureReason, 'permissions'>; accessDenied?: true };

export type RightsizingAccountState = Exclude<RightsizingSourceRead['state'], 'available' | 'couldnt_check'>;

export interface RightsizingSource {
  readonly provider: 'aws_compute_optimizer';
  /** Reads the account's own evidence for `region`. Never throws. `now` decides active_not_ready (default: the clock). */
  read(input: { region: string; now?: Date }): Promise<RightsizingSourceRead>;
}
