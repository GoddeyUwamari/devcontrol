/**
 * Fargate usage-type classifier (ECS/Fargate plan item 3). Pure: no AWS,
 * database or clock reads.
 *
 * A Cost Explorer USAGE_TYPE value under the "Amazon Elastic Container
 * Service" SERVICE is matched EXACTLY (case-sensitive, as Cost Explorer's
 * dimension values are) against the table below, either as given or after
 * one leading region prefix. Nothing is matched by substring, so a name
 * DevControl doesn't know is never guessed into a component: it is
 * 'other_fargate', kept in every total, and its name (only its name) is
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
 *     confirms them; a different spelling lands in 'other_fargate', never in
 *     a wrong component.
 */

export type FargateComponent =
  | 'vcpu'
  | 'memory'
  | 'ephemeral_storage'
  | 'spot_vcpu'
  | 'spot_memory'
  | 'windows_os_license'
  | 'other_fargate'
  | 'ecs_not_fargate';

/** The components that are Fargate charges, in display order. 'ecs_not_fargate' is not one of them. */
export const FARGATE_COMPONENTS: readonly FargateComponent[] = [
  'vcpu',
  'memory',
  'ephemeral_storage',
  'spot_vcpu',
  'spot_memory',
  'windows_os_license',
  'other_fargate',
];

/** Every component, Fargate first. */
export const ALL_COMPONENTS: readonly FargateComponent[] = [...FARGATE_COMPONENTS, 'ecs_not_fargate'];

export type CpuArchitecture = 'x86' | 'arm';
export type FargateOs = 'linux' | 'windows';

/** Where a name in the table comes from. */
export type UsageTypeNaming = 'aws_price_list' | 'pending_verification';

export interface UsageTypeClass {
  component: FargateComponent;
  /** null when the name doesn't say (ephemeral storage, non-Fargate ECS, unrecognised). */
  architecture: CpuArchitecture | null;
  os: FargateOs | null;
  /** false only for 'other_fargate'. */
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

const UNRECOGNISED: UsageTypeClass = Object.freeze({ component: 'other_fargate', architecture: null, os: null, recognised: false, naming: null });

/** The component of one ECS USAGE_TYPE value. Never throws; anything not in the table is 'other_fargate'. */
export function classifyUsageType(usageType: string): UsageTypeClass {
  if (typeof usageType !== 'string' || usageType === '') return UNRECOGNISED;
  const direct = lookup(usageType);
  if (direct) return { ...direct, recognised: true };
  const prefix = REGION_PREFIX.exec(usageType);
  if (prefix) {
    const rest = lookup(usageType.slice(prefix[0].length));
    if (rest) return { ...rest, recognised: true };
  }
  return UNRECOGNISED;
}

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

/** A usage-type name as it may be logged: printable ASCII only, at most 120 characters. */
export function usageTypeForLog(usageType: string): string {
  return String(usageType).replace(/[^\x20-\x7e]/g, '?').slice(0, 120);
}
