/**
 * What DevControl read when the approval was given, built by the server only
 * and stored with it. No account number, ARN or email, and no price: "No price" for every
 * instance type until reliable EC2 pricing ships (founder, 2026-12-19). The
 * finding's own savings figure is not read here, because it can be a default.
 */
import { createHash } from 'crypto';
import type { InstanceFacts } from './instance-read';
import { tagValue } from './instance-read';
import type { Risk } from './risk';

export interface EvidenceInput {
  region: string;
  instanceId: string;
  accountNickname: string | null;
  facts: InstanceFacts;
  finding: { id: string; ruleVersion: number; evaluatedAt: string; windowStart: unknown; windowEnd: unknown; worst: unknown };
  risk: Risk;
}

export function buildEvidence(input: EvidenceInput): Record<string, unknown> {
  const { facts } = input;
  const root = facts.rootVolume !== null && facts.rootVolume !== 'unreadable' ? facts.rootVolume : null;
  return {
    v: 1,
    instance: {
      id: input.instanceId, region: input.region, account_nickname: input.accountNickname,
      type: facts.instanceType, launch_time: facts.launchTime, platform_details: facts.platformDetails, tenancy: facts.tenancy,
      root_volume: root && { id: root.id, size_gb: root.sizeGb, type: root.type, encrypted: root.encrypted },
      auto_assigned_public_ip: facts.autoAssignedPublicIp, elastic_ip: facts.elasticIp,
    },
    tags: { owner: tagValue(facts.tags, 'owner'), team: tagValue(facts.tags, 'team'), environment: tagValue(facts.tags, 'environment') },
    finding: {
      id: input.finding.id, rule_version: input.finding.ruleVersion, evaluated_at: input.finding.evaluatedAt,
      window_start: input.finding.windowStart ?? null, window_end: input.finding.windowEnd ?? null, worst: input.finding.worst ?? null,
    },
    risk: { level: input.risk.level, reasons: input.risk.reasons },
    savings: { state: 'no_price', reason: 'ec2_pricing_not_available' },
  };
}

/** JSON with sorted keys, so equal content always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function evidenceHash(evidence: Record<string, unknown>): Buffer {
  return createHash('sha256').update(canonicalJson(evidence)).digest();
}
