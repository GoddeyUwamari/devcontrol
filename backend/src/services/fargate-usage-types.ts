/**
 * Fargate usage-type classifier (ECS/Fargate plan item 3). Pure: no AWS,
 * database or clock reads.
 *
 * A Cost Explorer USAGE_TYPE value under the "Amazon Elastic Container
 * Service" SERVICE is matched EXACTLY (case-sensitive, as Cost Explorer's
 * dimension values are) against the table below, either as given or after
 * one leading region prefix. Nothing is matched by substring, so a name
 * DevControl doesn't know is never guessed into a component. It goes to one of
 * two "other" buckets (fix round H-1, founder ruling: kept separate):
 *   - 'other_fargate' when it has the Fargate shape: after at most one region
 *     prefix it starts with "Fargate-" or "SpotUsage-Fargate-" (FARGATE_SHAPE).
 *     It counts towards the Fargate total.
 *   - 'other_ecs' otherwise. It is NOT a Fargate component and never adds to
 *     the Fargate total; it is still in the ECS net.
 * Either way it is kept in every ECS total, and its name (only its name) is
 * logged by the caller (S-1).
 *
 * Sources (fargate-spend-build.md §2):
 *   - AWS's public Price List offer file for AmazonECS (offer version
 *     20261125150250, published 2026-11-25), every product's `usagetype`:
 *     the on-demand Fargate names (x86, ARM, Windows, Windows OS licence,
 *     ephemeral storage) and the non-Fargate ECS names, with their region
 *     prefixes. In that file Fargate names always carry a region prefix
 *     (USE1-, EU-, APS9-, ...), while us-east-1's ECS Managed Instances names
 *     carry none, so both forms are accepted.
 *   - AWS Fargate pricing (aws.amazon.com/fargate/pricing): the variants are
 *     Linux/x86, Linux/ARM and Windows/x86; Fargate Spot is Linux only.
 *   - Fargate Spot names are NOT in AWS's price list (Spot is not priced
 *     there) and no AWS documentation page lists them. The two GB-Hours names
 *     are recorded in a third-party CUR catalogue (cur.vantage.sh); the two
 *     vCPU names follow AWS's "SpotUsage" prefix convention (EC2 Spot data
 *     feed documentation) applied to the on-demand vCPU names. All four are
 *     naming 'pending_verification' until a real Cost Explorer response
 *     confirms them, and the API marks them 'unverified' (M-1). A different
 *     spelling lands in an Other bucket, never in a wrong component.
 */

export type FargateComponent =
  | 'vcpu'
  | 'memory'
  | 'ephemeral_storage'
  | 'spot_vcpu'
  | 'spot_memory'
  | 'windows_os_license'
  | 'other_fargate'
  | 'ecs_not_fargate'
  | 'other_ecs';

/** The components that are Fargate charges, in display order. 'ecs_not_fargate' and 'other_ecs' are not. */
export const FARGATE_COMPONENTS: readonly FargateComponent[] = [
  'vcpu',
  'memory',
  'ephemeral_storage',
  'spot_vcpu',
  'spot_memory',
  'windows_os_license',
  'other_fargate',
];

/** Every component, Fargate first, then the two ECS buckets that are not Fargate. */
export const ALL_COMPONENTS: readonly FargateComponent[] = [...FARGATE_COMPONENTS, 'ecs_not_fargate', 'other_ecs'];

export type CpuArchitecture = 'x86' | 'arm';
export type FargateOs = 'linux' | 'windows';

/** Where a name in the table comes from. */
export type UsageTypeNaming = 'aws_price_list' | 'pending_verification';

export interface UsageTypeClass {
  component: FargateComponent;
  /** null when the name doesn't say (ephemeral storage, non-Fargate ECS, unrecognised). */
  architecture: CpuArchitecture | null;
  os: FargateOs | null;
  /** false only for 'other_fargate' and 'other_ecs'. */
  recognised: boolean;
  /** null for an unrecognised name. */
  naming: UsageTypeNaming | null;
}

type Entry = Omit<UsageTypeClass, 'recognised'>;

const known = (component: FargateComponent, architecture: CpuArchitecture | null, os: FargateOs | null, naming: UsageTypeNaming = 'aws_price_list'): Entry => ({
  component,
  architecture,
  os,
  naming,
});

/**
 * The names, without their region prefix. Plain "Fargate-…" is Linux/x86:
 * the price list marks ARM and Windows in the name and in its
 * cpuArchitecture / operatingSystem attributes, and Fargate has no other
 * variant (pricing page).
 */
export const FARGATE_USAGE_TYPES: Readonly<Record<string, Entry>> = Object.freeze({
  'Fargate-vCPU-Hours:perCPU': known('vcpu', 'x86', 'linux'),
  'Fargate-GB-Hours': known('memory', 'x86', 'linux'),
  'Fargate-ARM-vCPU-Hours:perCPU': known('vcpu', 'arm', 'linux'),
  'Fargate-ARM-GB-Hours': known('memory', 'arm', 'linux'),
  'Fargate-Windows-vCPU-Hours:perCPU': known('vcpu', 'x86', 'windows'),
  'Fargate-Windows-GB-Hours': known('memory', 'x86', 'windows'),
  'Fargate-Windows-OS-Hours:perCPU': known('windows_os_license', 'x86', 'windows'),
  'Fargate-EphemeralStorage-GB-Hours': known('ephemeral_storage', null, null),
  'SpotUsage-Fargate-vCPU-Hours:perCPU': known('spot_vcpu', 'x86', 'linux', 'pending_verification'),
  'SpotUsage-Fargate-GB-Hours': known('spot_memory', 'x86', 'linux', 'pending_verification'),
  'SpotUsage-Fargate-ARM-vCPU-Hours:perCPU': known('spot_vcpu', 'arm', 'linux', 'pending_verification'),
  'SpotUsage-Fargate-ARM-GB-Hours': known('spot_memory', 'arm', 'linux', 'pending_verification'),
  // ECS charges that are not Fargate (price list): EC2 launch-type metering, ECS Anywhere, Managed Instances below.
  'ECS-EC2-vCPU-Hours': known('ecs_not_fargate', null, null),
  'ECS-EC2-GB-Hours': known('ecs_not_fargate', null, null),
  'ECS-Anywhere-Instance-hours': known('ecs_not_fargate', null, null),
  'ECS-Anywhere-Instance-hours-WithFree': known('ecs_not_fargate', null, null),
});

/** ECS Managed Instances: one name per instance type, e.g. "ECS-Managed-Instances:c5.large-management-hours". */
const MANAGED_INSTANCES = /^ECS-Managed-Instances:[a-z0-9][a-z0-9.\-]*-management-hours$/;

/**
 * One region prefix: 2-4 capitals and up to two digits, then "-". Covers every
 * prefix in the price list (USE1, EU, APS9, UGW1, ...) and a later two-digit one.
 */
const REGION_PREFIX = /^[A-Z]{2,4}[0-9]{0,2}-/;

function lookup(name: string): Entry | null {
  if (Object.prototype.hasOwnProperty.call(FARGATE_USAGE_TYPES, name)) return FARGATE_USAGE_TYPES[name];
  if (MANAGED_INSTANCES.test(name)) return known('ecs_not_fargate', null, null);
  return null;
}

/**
 * The Fargate shape of an unrecognised name (H-1): at most one region prefix
 * (REGION_PREFIX), then "Fargate-" or "SpotUsage-Fargate-", case-sensitive.
 * "Fargate" anywhere else in the name (USE1-ECS-SomeNewNonFargate-Hours,
 * use1-Fargate-…, two prefixes) is not the shape: such a name is 'other_ecs',
 * so a name DevControl can't place never raises the Fargate total.
 */
const FARGATE_SHAPE = new RegExp(`^(?:${REGION_PREFIX.source.slice(1)})?(?:SpotUsage-)?Fargate-`);

const UNRECOGNISED_FARGATE: UsageTypeClass = Object.freeze({ component: 'other_fargate', architecture: null, os: null, recognised: false, naming: null });
const UNRECOGNISED_ECS: UsageTypeClass = Object.freeze({ component: 'other_ecs', architecture: null, os: null, recognised: false, naming: null });

/**
 * The component of one ECS USAGE_TYPE value. Never throws. A name not in the
 * table is 'other_fargate' when it has the Fargate shape, else 'other_ecs'.
 */
export function classifyUsageType(usageType: string): UsageTypeClass {
  if (typeof usageType !== 'string' || usageType === '') return UNRECOGNISED_ECS;
  const direct = lookup(usageType);
  if (direct) return { ...direct, recognised: true };
  const prefix = REGION_PREFIX.exec(usageType);
  if (prefix) {
    const rest = lookup(usageType.slice(prefix[0].length));
    if (rest) return { ...rest, recognised: true };
  }
  return FARGATE_SHAPE.test(usageType) ? UNRECOGNISED_FARGATE : UNRECOGNISED_ECS;
}

/**
 * How far a bucket's names are confirmed (M-1), carried in the API for every
 * bucket and every byUsageType row:
 *   - 'verified': every name is AWS-published (the AmazonECS price list);
 *   - 'unverified': matched exactly, but the names come from a third party or
 *     are inferred (the four Fargate Spot names) and no real Cost Explorer
 *     response has confirmed them yet. Never to be shown as verified Fargate
 *     Spot: the UI shows such a bucket as unconfirmed, or folds it into Other;
 *   - 'unrecognised': names DevControl doesn't recognise ('other_fargate',
 *     'other_ecs').
 */
export type UsageTypeVerification = 'verified' | 'unverified' | 'unrecognised';

export function verificationOf(cls: Pick<UsageTypeClass, 'recognised' | 'naming'>): UsageTypeVerification {
  if (!cls.recognised) return 'unrecognised';
  return cls.naming === 'aws_price_list' ? 'verified' : 'unverified';
}

/**
 * Each bucket's verification, derived from the table: a bucket is 'verified'
 * only when every name that lands in it is AWS-published. (Managed Instances
 * names, matched by pattern, are AWS-published: 'ecs_not_fargate'.)
 */
export const COMPONENT_VERIFICATION: Readonly<Record<FargateComponent, UsageTypeVerification>> = Object.freeze(
  Object.fromEntries(
    ALL_COMPONENTS.map((component) => {
      if (component === 'other_fargate' || component === 'other_ecs') return [component, 'unrecognised'];
      const entries = Object.values(FARGATE_USAGE_TYPES).filter((e) => e.component === component);
      return [component, entries.every((e) => e.naming === 'aws_price_list') ? 'verified' : 'unverified'];
    })
  ) as Record<FargateComponent, UsageTypeVerification>
);

/**
 * Cost Explorer RECORD_TYPE values whose USAGE_TYPE says what was used: their
 * amounts are split into components. Every other record type (Credit, Refund,
 * Tax, SavingsPlanNegation, discounts, fees, and any value AWS adds later) is
 * an adjustment: kept by its own name and in the net, never attributed to a
 * component.
 */
export const USAGE_RECORD_TYPES: ReadonlySet<string> = new Set(['Usage', 'DiscountedUsage', 'SavingsPlanCoveredUsage']);

export function isUsageRecordType(recordType: string): boolean {
  return USAGE_RECORD_TYPES.has(recordType);
}

/** Six or more digits in a row (the S-1 rule of utils/aws-error-log.ts): an account ID is twelve. */
const LONG_DIGIT_RUN = /[0-9]{6,}/g;

/**
 * A usage-type name as it may be logged: printable ASCII only, every run of six
 * or more digits replaced by "#" (S-1: an unknown name could carry an account
 * ID), at most 120 characters.
 */
export function usageTypeForLog(usageType: string): string {
  return String(usageType).replace(/[^\x20-\x7e]/g, '?').replace(LONG_DIGIT_RUN, '#').slice(0, 120);
}
