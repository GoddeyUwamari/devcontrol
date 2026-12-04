/**
 * Fargate usage-type classifier (fargate-usage-types.ts): every known name,
 * with and without each region prefix in AWS's public AmazonECS price list
 * (offer 20261125150250), ARM, Windows, Spot and non-Fargate ECS names, and
 * unknown names, which are 'other_fargate', never guessed.
 */
import {
  ALL_COMPONENTS,
  classifyUsageType,
  FARGATE_COMPONENTS,
  FARGATE_USAGE_TYPES,
  isUsageRecordType,
  usageTypeForLog,
  type FargateComponent,
} from '../fargate-usage-types';

/** Every region prefix on a Fargate usage type in the AmazonECS price list (36), plus a later two-digit one. */
const PRICE_LIST_PREFIXES = [
  'AFS1', 'APE1', 'APE2', 'APN1', 'APN2', 'APN3', 'APS1', 'APS2', 'APS3', 'APS4', 'APS5', 'APS6', 'APS7', 'APS8', 'APS9',
  'CAN1', 'CAN2', 'EU', 'EUC1', 'EUC2', 'EUN1', 'EUS1', 'EUS2', 'EUW2', 'EUW3', 'ILC1', 'MEC1', 'MES1', 'MXC1', 'SAE1',
  'UGE1', 'UGW1', 'USE1', 'USE2', 'USW1', 'USW2',
];
const PREFIXES = ['', ...PRICE_LIST_PREFIXES.map((p) => `${p}-`), 'APS10-'];

type Row = [name: string, component: FargateComponent, architecture: 'x86' | 'arm' | null, os: 'linux' | 'windows' | null, naming: 'aws_price_list' | 'pending_verification'];

const KNOWN: Row[] = [
  ['Fargate-vCPU-Hours:perCPU', 'vcpu', 'x86', 'linux', 'aws_price_list'],
  ['Fargate-GB-Hours', 'memory', 'x86', 'linux', 'aws_price_list'],
  ['Fargate-ARM-vCPU-Hours:perCPU', 'vcpu', 'arm', 'linux', 'aws_price_list'],
  ['Fargate-ARM-GB-Hours', 'memory', 'arm', 'linux', 'aws_price_list'],
  ['Fargate-Windows-vCPU-Hours:perCPU', 'vcpu', 'x86', 'windows', 'aws_price_list'],
  ['Fargate-Windows-GB-Hours', 'memory', 'x86', 'windows', 'aws_price_list'],
  ['Fargate-Windows-OS-Hours:perCPU', 'windows_os_license', 'x86', 'windows', 'aws_price_list'],
  ['Fargate-EphemeralStorage-GB-Hours', 'ephemeral_storage', null, null, 'aws_price_list'],
  ['SpotUsage-Fargate-vCPU-Hours:perCPU', 'spot_vcpu', 'x86', 'linux', 'pending_verification'],
  ['SpotUsage-Fargate-GB-Hours', 'spot_memory', 'x86', 'linux', 'pending_verification'],
  ['SpotUsage-Fargate-ARM-vCPU-Hours:perCPU', 'spot_vcpu', 'arm', 'linux', 'pending_verification'],
  ['SpotUsage-Fargate-ARM-GB-Hours', 'spot_memory', 'arm', 'linux', 'pending_verification'],
  ['ECS-EC2-vCPU-Hours', 'ecs_not_fargate', null, null, 'aws_price_list'],
  ['ECS-EC2-GB-Hours', 'ecs_not_fargate', null, null, 'aws_price_list'],
  ['ECS-Anywhere-Instance-hours', 'ecs_not_fargate', null, null, 'aws_price_list'],
  ['ECS-Anywhere-Instance-hours-WithFree', 'ecs_not_fargate', null, null, 'aws_price_list'],
];

describe('classifyUsageType: every known name, with every price-list region prefix and none', () => {
  it('the table here covers every entry of FARGATE_USAGE_TYPES, and nothing else', () => {
    expect(KNOWN.map(([name]) => name).sort()).toEqual(Object.keys(FARGATE_USAGE_TYPES).sort());
  });

  for (const [name, component, architecture, os, naming] of KNOWN) {
    it(`${name} -> ${component}${architecture ? ` (${architecture}` : ''}${os ? `, ${os})` : architecture ? ')' : ''}`, () => {
      for (const prefix of PREFIXES) {
        expect([prefix + name, classifyUsageType(prefix + name)]).toEqual([
          prefix + name,
          { component, architecture, os, recognised: true, naming },
        ]);
      }
    });
  }

  it('Spot names never classify as on-demand, and on-demand never as Spot', () => {
    for (const prefix of PREFIXES) {
      expect(classifyUsageType(`${prefix}SpotUsage-Fargate-GB-Hours`).component).toBe('spot_memory');
      expect(classifyUsageType(`${prefix}Fargate-GB-Hours`).component).toBe('memory');
      expect(classifyUsageType(`${prefix}SpotUsage-Fargate-ARM-vCPU-Hours:perCPU`).component).toBe('spot_vcpu');
      expect(classifyUsageType(`${prefix}Fargate-ARM-vCPU-Hours:perCPU`).component).toBe('vcpu');
    }
  });

  it('ECS Managed Instances management hours: us-east-1 carries no prefix in the price list, other regions do', () => {
    for (const name of [
      'ECS-Managed-Instances:c5.large-management-hours',
      'ECS-Managed-Instances:c5ad.12xlarge-management-hours',
      'USW2-ECS-Managed-Instances:z1d.metal-management-hours',
      'AFS1-ECS-Managed-Instances:c5.24xlarge-management-hours',
      'EU-ECS-Managed-Instances:m7i-flex.large-management-hours',
    ]) {
      expect([name, classifyUsageType(name)]).toEqual([name, { component: 'ecs_not_fargate', architecture: null, os: null, recognised: true, naming: 'aws_price_list' }]);
    }
  });
});

describe('classifyUsageType: anything else is Other Fargate, never guessed', () => {
  const UNKNOWN = [
    'USE1-Fargate-GPU-Hours', // a new Fargate meter
    'USE1-Fargate-vCPU-Hours:perCPU-v2', // a known name with a suffix
    'USE1-Fargate-vCPU-Hours', // a known name missing ":perCPU"
    'use1-Fargate-GB-Hours', // lower-case prefix: Cost Explorer values are case-sensitive
    'USE1-fargate-gb-hours',
    'USE1-USE2-Fargate-GB-Hours', // two prefixes
    'X-Fargate-GB-Hours', // a one-letter "prefix"
    'USE123-Fargate-GB-Hours', // three digits
    'USE1-',
    'USE1-SpotUsage:m5.large', // EC2 Spot naming, not Fargate
    'SpotUsage-Fargate-Windows-GB-Hours', // Spot is Linux only
    'USE1-Fargate-Windows-ARM-GB-Hours',
    'USE1-ECS-Managed-Instances:-management-hours',
    'USE1-ECS-Managed-Instances:c5.large',
    'Fargate',
    ' USE1-Fargate-GB-Hours',
    'USE1-Fargate-GB-Hours ',
    'NoUsageType',
    '',
  ];
  for (const name of UNKNOWN) {
    it(JSON.stringify(name), () => {
      expect(classifyUsageType(name)).toEqual({ component: 'other_fargate', architecture: null, os: null, recognised: false, naming: null });
    });
  }

  it('a non-string never throws', () => {
    expect(classifyUsageType(undefined as unknown as string).component).toBe('other_fargate');
    expect(classifyUsageType(null as unknown as string).component).toBe('other_fargate');
  });

  it('a name on Object.prototype is not a table entry', () => {
    expect(classifyUsageType('constructor').recognised).toBe(false);
    expect(classifyUsageType('USE1-toString').recognised).toBe(false);
  });
});

describe('components and record types', () => {
  it('Fargate components are every component but ecs_not_fargate, Other Fargate included', () => {
    expect(FARGATE_COMPONENTS).toEqual(['vcpu', 'memory', 'ephemeral_storage', 'spot_vcpu', 'spot_memory', 'windows_os_license', 'other_fargate']);
    expect(ALL_COMPONENTS).toEqual([...FARGATE_COMPONENTS, 'ecs_not_fargate']);
  });

  it('usage record types are split into components; every other record type is an adjustment', () => {
    for (const t of ['Usage', 'DiscountedUsage', 'SavingsPlanCoveredUsage']) expect(isUsageRecordType(t)).toBe(true);
    for (const t of ['Credit', 'Refund', 'Tax', 'SavingsPlanNegation', 'SavingsPlanRecurringFee', 'Enterprise Discount Program Discount', 'usage', 'Something new', '']) {
      expect(isUsageRecordType(t)).toBe(false);
    }
  });

  it('usageTypeForLog keeps printable ASCII only and at most 120 characters', () => {
    expect(usageTypeForLog('USE1-Fargate-GPU-Hours')).toBe('USE1-Fargate-GPU-Hours');
    expect(usageTypeForLog('A\nB\u001b[31mC ')).toBe('A?B?[31mC?');
    expect(usageTypeForLog('x'.repeat(500))).toHaveLength(120);
  });
});
