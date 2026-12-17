/**
 * Guards the Optimization Rule Registry (config/optimization-rules.ts):
 *
 *  - stable, unique, machine-readable rule IDs
 *  - the exact set of rules the Phase 1 product spec calls "implemented"
 *    today, no more and no less -- this is the test that would fail if
 *    someone flipped a 'planned' rule to 'implemented' without actually
 *    wiring an analyzer for it (or vice versa)
 *  - every 'implemented' rule carries the `issue` identity its detector
 *    actually emits (cost-optimization.service.ts), and no 'planned' rule
 *    fabricates one
 *  - every rule's `service` is one of the 12 canonical coverage groups
 *  - summary counts are derived, never hardcoded, and stay internally
 *    consistent with the registry contents
 */
import {
  OPTIMIZATION_RULES,
  OPTIMIZATION_RULE_SERVICES,
  OPTIMIZATION_RULE_SERVICE_DISPLAY_NAMES,
  serviceDisplayName,
  getOptimizationRules,
  getImplementedOptimizationRules,
  getOptimizationRuleSummary,
  ISSUE_EC2_IDLE_INSTANCE,
  ISSUE_EC2_UNUSED_ELASTIC_IP,
  ISSUE_EC2_RESERVED_INSTANCE_OPPORTUNITY,
  ISSUE_EBS_UNATTACHED_VOLUME,
  ISSUE_EBS_GP2_TO_GP3,
  ISSUE_S3_LIFECYCLE_OPTIMIZATION,
  ISSUE_LAMBDA_LOW_USAGE,
  ISSUE_DYNAMODB_CAPACITY,
  ISSUE_DYNAMODB_ON_DEMAND_VS_PROVISIONED,
  ISSUE_RDS_IDLE_INSTANCE,
  ISSUE_EBS_OLD_SNAPSHOT,
  ISSUE_NAT_GATEWAY_IDLE,
  ISSUE_EKS_EXTENDED_SUPPORT,
  ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION,
} from '../optimization-rules';

describe('OPTIMIZATION_RULES: identity', () => {
  it('has no duplicate rule IDs', () => {
    const ids = OPTIMIZATION_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('uses lower_snake_case IDs', () => {
    for (const rule of OPTIMIZATION_RULES) {
      expect(rule.id).toMatch(/^[a-z0-9]+(_[a-z0-9]+)*$/);
    }
  });

  it('every rule belongs to one of the 12 canonical coverage services', () => {
    for (const rule of OPTIMIZATION_RULES) {
      expect(OPTIMIZATION_RULE_SERVICES).toContain(rule.service);
    }
  });

  it('covers all 12 canonical services with at least one rule', () => {
    const covered = new Set(OPTIMIZATION_RULES.map((r) => r.service));
    for (const service of OPTIMIZATION_RULE_SERVICES) {
      expect(covered.has(service)).toBe(true);
    }
  });
});

describe('OPTIMIZATION_RULES: implemented vs planned truthfulness', () => {
  // The only rules with a real analyzer as of Phase 1 -- must match
  // cost-optimization.service.ts's analyzeAllResources() exactly. Changing
  // this list here without also wiring (or removing) the corresponding
  // detector is exactly the "claim a rule is implemented merely because it
  // exists in the registry" failure this test exists to catch.
  const EXPECTED_IMPLEMENTED_IDS = [
    'ec2_idle',
    'ec2_unused_elastic_ip',
    'ec2_reserved_instances',
    'ebs_unattached',
    'ebs_gp2_to_gp3',
    's3_lifecycle',
    'lambda_low_usage',
    'dynamodb_capacity',
    'dynamodb_capacity_mode',
    // C1
    'rds_idle',
    'ebs_old_snapshots',
    // C2
    'nat_gateway_idle',
    // C3a (the planned id promoted, founder ruling D2)
    'cloudwatch_unused_logs',
    // C3b (the planned id promoted, founder ruling D2)
    'cloudwatch_log_retention',
    // EKS extended support (a new id; Stage A §18)
    'eks_extended_support',
  ].sort();

  it('marks exactly the currently-wired detectors as implemented', () => {
    const implementedIds = getImplementedOptimizationRules().map((r) => r.id).sort();
    expect(implementedIds).toEqual(EXPECTED_IMPLEMENTED_IDS);
  });

  it('every implemented rule carries the exact issue identity its detector emits', () => {
    const byId = Object.fromEntries(OPTIMIZATION_RULES.map((r) => [r.id, r]));
    expect(byId['ec2_idle'].issue).toBe(ISSUE_EC2_IDLE_INSTANCE);
    expect(byId['ec2_unused_elastic_ip'].issue).toBe(ISSUE_EC2_UNUSED_ELASTIC_IP);
    expect(byId['ec2_reserved_instances'].issue).toBe(ISSUE_EC2_RESERVED_INSTANCE_OPPORTUNITY);
    expect(byId['ebs_unattached'].issue).toBe(ISSUE_EBS_UNATTACHED_VOLUME);
    expect(byId['ebs_gp2_to_gp3'].issue).toBe(ISSUE_EBS_GP2_TO_GP3);
    expect(byId['s3_lifecycle'].issue).toBe(ISSUE_S3_LIFECYCLE_OPTIMIZATION);
    expect(byId['lambda_low_usage'].issue).toBe(ISSUE_LAMBDA_LOW_USAGE);
    expect(byId['dynamodb_capacity'].issue).toBe(ISSUE_DYNAMODB_CAPACITY);
    expect(byId['dynamodb_capacity_mode'].issue).toBe(ISSUE_DYNAMODB_ON_DEMAND_VS_PROVISIONED);
    expect(byId['rds_idle'].issue).toBe(ISSUE_RDS_IDLE_INSTANCE);
    expect(byId['ebs_old_snapshots'].issue).toBe(ISSUE_EBS_OLD_SNAPSHOT);
    expect(byId['nat_gateway_idle'].issue).toBe(ISSUE_NAT_GATEWAY_IDLE);
    expect(byId['eks_extended_support'].issue).toBe(ISSUE_EKS_EXTENDED_SUPPORT);
  });

  it('C1: the two new checks are named as prospects see them', () => {
    const byId = Object.fromEntries(OPTIMIZATION_RULES.map((r) => [r.id, r]));
    expect(byId['rds_idle']).toMatchObject({ service: 'RDS', name: 'Idle RDS instances', status: 'implemented' });
    expect(byId['ebs_old_snapshots']).toMatchObject({ service: 'EBS', name: 'Old EBS snapshots', status: 'implemented' });
    // The idle identity is not the retired oversized-RDS identity.
    expect(ISSUE_RDS_IDLE_INSTANCE).not.toBe('Oversized Instance');
  });

  it('C2: idle NAT gateways is its own check, the data-processing check stays planned, and the registry is 12 of 34', () => {
    const byId = Object.fromEntries(OPTIMIZATION_RULES.map((r) => [r.id, r]));
    expect(byId['nat_gateway_idle']).toEqual({
      id: 'nat_gateway_idle',
      service: 'NAT Gateway',
      name: 'Idle NAT gateways',
      detail: 'No connections and no traffic in either direction in any hour for 32 days; regional NAT gateways are not checked; savings estimated at the regional hourly list price',
      status: 'implemented',
      issue: 'Idle NAT Gateway',
    });
    expect(byId['nat_gateway_data_processing']).toMatchObject({ service: 'NAT Gateway', status: 'planned' });
    expect(byId['nat_gateway_data_processing'].issue).toBeUndefined();
    // C3a (promoted planned id, no padding: founder ruling D2): 13 of 34, 21 planned, 8 services.
    // EKS extended support (a new id, Stage A §14): 14 of 35, 21 planned, 9 services.
    // C3b (promoted planned id, no padding: founder ruling D2): 15 of 35, 20 planned, 9 services.
    expect(getImplementedOptimizationRules()).toHaveLength(15);
    expect(OPTIMIZATION_RULES).toHaveLength(35);
    expect(OPTIMIZATION_RULES.filter((r) => r.status === 'planned')).toHaveLength(20);
    expect(new Set(getImplementedOptimizationRules().map((r) => r.service)).size).toBe(9);
  });

  it('EKS extended support: a new implemented id with its own issue and approved copy; the two planned EKS checks stay planned', () => {
    const byId = Object.fromEntries(OPTIMIZATION_RULES.map((r) => [r.id, r]));
    expect(byId['eks_extended_support']).toEqual({
      id: 'eks_extended_support',
      service: 'EKS',
      name: 'EKS extended support',
      detail: 'Clusters whose Kubernetes version AWS lists as in extended support and whose upgrade policy allows it; Outposts local clusters are not checked; savings estimated at the regional extended-support hourly list price',
      status: 'implemented',
      issue: 'EKS Extended Support',
    });
    expect(ISSUE_EKS_EXTENDED_SUPPORT).toBe('EKS Extended Support');
    for (const id of ['eks_capacity', 'eks_underutilized_nodes']) {
      expect(byId[id]).toMatchObject({ service: 'EKS', status: 'planned' });
      expect(byId[id].issue).toBeUndefined();
    }
    // Never a target version or a billing claim in the catalog copy.
    expect(byId['eks_extended_support'].detail).not.toMatch(/\b1\.\d+|billed|upgrade to/);
  });

  it('C3a: unused log groups is the promoted planned id, active with its own issue', () => {
    const byId = Object.fromEntries(OPTIMIZATION_RULES.map((r) => [r.id, r]));
    expect(byId['cloudwatch_unused_logs']).toEqual({
      id: 'cloudwatch_unused_logs',
      service: 'CloudWatch',
      name: 'Unused log groups',
      detail: 'No new log events for 90 days, confirmed by the newest log stream, in a log group at least 90 days old that stores about 35.7 GB or more; no dollar estimate',
      status: 'implemented',
      issue: 'Unused Log Group',
    });
  });

  it('C3b: log retention is the promoted planned id (same id), active with its own issue and the approved S4/S5 copy', () => {
    const byId = Object.fromEntries(OPTIMIZATION_RULES.map((r) => [r.id, r]));
    expect(byId['cloudwatch_log_retention']).toEqual({
      id: 'cloudwatch_log_retention',
      service: 'CloudWatch',
      name: 'Log groups kept forever',
      detail: 'Log groups set to never expire that store about 35.7 GB or more; no dollar estimate, because the retention you need is yours to decide',
      status: 'implemented',
      issue: 'Log Group With No Retention Limit',
    });
    expect(ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION).toBe('Log Group With No Retention Limit');
    // The planned row's wording is gone (it claimed knowledge of compliance needs; review N-5).
    expect(OPTIMIZATION_RULES.some((r) => r.name === 'Excessive log retention' || (r.service === 'CloudWatch' && /compliance/i.test(r.detail)))).toBe(false);
  });

  it('rds_rightsizing is retired to planned: no issue identity, and the detail says what evidence is missing', () => {
    const rule = OPTIMIZATION_RULES.find((r) => r.id === 'rds_rightsizing')!;
    expect(rule.status).toBe('planned');
    expect(rule.issue).toBeUndefined();
    expect(rule.detail).toBe('Needs utilisation data (CPU, connections, memory); not evaluated');
  });

  it('no planned rule fabricates an issue identity', () => {
    const planned = OPTIMIZATION_RULES.filter((r) => r.status === 'planned');
    expect(planned.length).toBeGreaterThan(0);
    for (const rule of planned) {
      expect(rule.issue).toBeUndefined();
    }
  });

  it('every rule status is either implemented or planned -- no other value slips in', () => {
    for (const rule of OPTIMIZATION_RULES) {
      expect(['implemented', 'planned']).toContain(rule.status);
    }
  });
});

describe('OPTIMIZATION_RULES: the 30 target rule IDs from the Phase 1 product spec exist', () => {
  const TARGET_30_IDS = [
    'ec2_idle', 'ec2_rightsizing', 'ec2_old_generation', 'ec2_graviton',
    'ebs_unattached', 'ebs_gp2_to_gp3', 'ebs_oversized',
    'rds_idle', 'rds_rightsizing', 'rds_storage', 'rds_reserved_instance',
    's3_lifecycle', 's3_storage_class', 's3_noncurrent_versions',
    'lambda_memory', 'lambda_runtime', 'lambda_low_usage',
    'dynamodb_capacity', 'dynamodb_capacity_mode',
    'nat_gateway_data_processing',
    'ecs_rightsizing', 'ecs_capacity',
    'eks_capacity', 'eks_underutilized_nodes',
    'cloudwatch_unused_logs', 'cloudwatch_log_retention',
    'redshift_rightsizing', 'redshift_idle',
    'aurora_rightsizing', 'aurora_idle',
  ];

  it('registers all 30 target rule IDs', () => {
    expect(TARGET_30_IDS).toHaveLength(30);
    const registeredIds = new Set(OPTIMIZATION_RULES.map((r) => r.id));
    for (const id of TARGET_30_IDS) {
      expect(registeredIds.has(id)).toBe(true);
    }
  });
});

describe('getOptimizationRuleSummary', () => {
  it('derives counts that always sum correctly against the registry', () => {
    const summary = getOptimizationRuleSummary();
    expect(summary.totalRules).toBe(OPTIMIZATION_RULES.length);
    expect(summary.implementedCount + summary.plannedCount).toBe(summary.totalRules);
    expect(summary.implementedCount).toBe(getImplementedOptimizationRules().length);
  });

  it('never hardcodes 30 as the total -- the registry legitimately has more (2 pre-existing detectors outside the 30-rule target list)', () => {
    const summary = getOptimizationRuleSummary();
    expect(summary.totalRules).toBeGreaterThan(30);
  });

  it('per-service counts sum to the same total as the flat registry', () => {
    const summary = getOptimizationRuleSummary();
    const summedTotal = summary.services.reduce((sum, s) => sum + s.totalCount, 0);
    const summedImplemented = summary.services.reduce((sum, s) => sum + s.implementedCount, 0);
    expect(summedTotal).toBe(summary.totalRules);
    expect(summedImplemented).toBe(summary.implementedCount);
  });

  it('lists all 12 canonical services, even ones with zero implemented rules', () => {
    const summary = getOptimizationRuleSummary();
    expect(summary.services.map((s) => s.service)).toEqual([...OPTIMIZATION_RULE_SERVICES]);
    const zeroImplemented = summary.services.filter((s) => s.implementedCount === 0);
    expect(zeroImplemented.length).toBeGreaterThan(0);
  });
});

describe('getOptimizationRules', () => {
  it('returns the same array the registry exports', () => {
    expect(getOptimizationRules()).toBe(OPTIMIZATION_RULES);
  });
});

// Scan result banner PR (founder-locked, Nov 23): the Coverage card, the How DevControl checks text and the
// result banner name services by their display name, all computed from this registry.
describe('service display names', () => {
  const services = OPTIMIZATION_RULE_SERVICES as unknown as string[];
  const names = OPTIMIZATION_RULE_SERVICE_DISPLAY_NAMES as Record<string, string>;

  it('every service has a non-empty display name, and the summary carries it', () => {
    for (const service of OPTIMIZATION_RULE_SERVICES) {
      expect(typeof OPTIMIZATION_RULE_SERVICE_DISPLAY_NAMES[service]).toBe('string');
      expect(OPTIMIZATION_RULE_SERVICE_DISPLAY_NAMES[service].trim()).not.toBe('');
    }
    expect(getOptimizationRuleSummary().services.map((s) => s.displayName)).toEqual(
      OPTIMIZATION_RULE_SERVICES.map((s) => OPTIMIZATION_RULE_SERVICE_DISPLAY_NAMES[s])
    );
  });

  it('the active services today are EC2 · EBS · RDS · S3 · Lambda · DynamoDB · NAT Gateway · EKS · CloudWatch (15 active checks, C3b log retention)', () => {
    const summary = getOptimizationRuleSummary();
    expect(summary.implementedCount).toBe(15);
    expect(summary.services.filter((s) => s.implementedCount > 0).map((s) => s.displayName)).toEqual(['EC2', 'EBS', 'RDS', 'S3', 'Lambda', 'DynamoDB', 'NAT Gateway', 'EKS', 'CloudWatch']);
  });

  it('adding a rule increments the active count and adds its service (computed, not stored)', () => {
    const before = getOptimizationRuleSummary();
    OPTIMIZATION_RULES.push({ id: 'zz_fake_rule', service: 'ECS', name: 'Fake', detail: 'Fake', status: 'implemented', issue: 'Fake Issue' });
    try {
      const after = getOptimizationRuleSummary();
      expect(after.implementedCount).toBe(before.implementedCount + 1);
      expect(after.services.filter((s) => s.implementedCount > 0).map((s) => s.displayName)).toEqual(['EC2', 'EBS', 'RDS', 'S3', 'Lambda', 'DynamoDB', 'NAT Gateway', 'ECS', 'EKS', 'CloudWatch']);
    } finally {
      OPTIMIZATION_RULES.pop();
    }
  });

  it('a new service with a display name appears; one without a display name fails loudly', () => {
    services.push('Fake Service');
    OPTIMIZATION_RULES.push({ id: 'zz_fake_service_rule', service: 'Fake Service' as never, name: 'Fake', detail: 'Fake', status: 'implemented', issue: 'Fake Service Issue' });
    try {
      expect(() => getOptimizationRuleSummary()).toThrow('Optimization rule service "Fake Service" has no display name');
      names['Fake Service'] = 'Fake Service Name';
      try {
        expect(getOptimizationRuleSummary().services.find((s) => s.service === 'Fake Service')).toMatchObject({ displayName: 'Fake Service Name', implementedCount: 1 });
      } finally {
        delete names['Fake Service'];
      }
    } finally {
      OPTIMIZATION_RULES.pop();
      services.pop();
    }
  });

  it('serviceDisplayName refuses an unknown service', () => {
    expect(serviceDisplayName('EC2')).toBe('EC2');
    expect(() => serviceDisplayName('Nope')).toThrow('has no display name');
  });
});

describe('B6 (PR-1b part 2, Option B): preparing or publishing role contract v2 never turns rightsizing on', () => {
  it('ec2_rightsizing and ecs_rightsizing stay planned, with no issue; the shared gate is off', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isEc2RightsizingEnabled } = require('../ec2-rightsizing-rule') as typeof import('../ec2-rightsizing-rule');
    const byId = Object.fromEntries(OPTIMIZATION_RULES.map((r) => [r.id, r]));
    for (const id of ['ec2_rightsizing', 'ecs_rightsizing']) {
      expect({ id, status: byId[id]?.status, issue: (byId[id] as { issue?: string } | undefined)?.issue }).toEqual({ id, status: 'planned', issue: undefined });
    }
    expect(getImplementedOptimizationRules().map((r) => r.id)).not.toEqual(expect.arrayContaining(['ec2_rightsizing']));
    expect(getImplementedOptimizationRules().map((r) => r.id)).not.toEqual(expect.arrayContaining(['ecs_rightsizing']));
    expect(isEc2RightsizingEnabled()).toBe(false);
  });

  it('the three gate comments name C4b-on as the flip, never PR-2 (plumbing only, D1) nor the role contract v2 publication', () => {
    const fs = jest.requireActual<typeof import('fs')>('fs');
    const path = jest.requireActual<typeof import('path')>('path');
    const src = path.join(__dirname, '..', '..');
    for (const file of ['config/ec2-rightsizing-rule.ts', 'config/optimization-rules.ts', 'services/cost-optimization.service.ts']) {
      const text = fs.readFileSync(path.join(src, file), 'utf8');
      expect({
        file,
        publicationFlips: /until the role contract v2 publication PR/.test(text),
        pr2Flips: /until PR-2\b|PR-2 \(rightsizing itself\)/.test(text),
        namesC4bOn: /until C4b-on/.test(text),
      }).toEqual({ file, publicationFlips: false, pr2Flips: false, namesC4bOn: true });
    }
  });
});
