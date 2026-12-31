/**
 * One EC2 instance, one finding (C4b-on ON-6; build plan §4 identity, §6a, §9). The three forms a
 * finding about an instance can take:
 *   - "Idle Instance": DevControl's own low-activity check, with or without AWS's signal beside it;
 *   - "Idle instance, reported by AWS" and "EC2 Rightsizing": the rightsizing family.
 *
 * Identity: workspace + AWS account + region + instance, stored in the server-only key
 * c4b_server_identity with a fingerprint of what the customer saw. It only decides, on the server,
 * whether a stored row is about the same instance of the same account; it is never served (FD-2).
 *
 * Which rows a scan sees is the database's rule, not this module's: V1-A's policies (admin migration
 * 202701031200, aws_account_ref) hide another account's rows, with one account connected or with
 * several. The account stored here only says where the evidence came from. It still decides among
 * rows with no aws_account_ref, which V1-A shows while the workspace has at most one connection.
 *
 * Until V1-D drops it, the older unique key (organization, resource, issue) stands beside V1-A's,
 * which has the account in it. Till then an ACTIVE row of one account, hidden or not, keeps out
 * another account's finding of the same resource and issue.
 *
 * A decision holds until one of three things changes: the category, the instance type or the
 * recommended type. Anything else (a saving that drifts, a newer refresh) is new evidence only.
 *
 * Pure: no database, no AWS, no clock.
 */
import { createHash } from 'crypto';
import {
  AWS_IDLE_ESTIMATE_KEY,
  AWS_RIGHTSIZING_SIGNAL_KEY,
  C4B_SERVER_IDENTITY_KEY,
  EC2_RIGHTSIZING_KEY,
} from '../config/cost-finding-metadata';
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING } from '../config/optimization-rules';
import { ec2ResourceIdentity } from './ec2-rightsizing-evaluation';

/** The EC2 rightsizing check's two kinds of finding. */
export const EC2_RIGHTSIZING_FAMILY: readonly string[] = [ISSUE_EC2_RIGHTSIZING, ISSUE_EC2_AWS_IDLE];
/** Every form of a finding about an instance. */
export const EC2_FINDING_FORMS: readonly string[] = [ISSUE_EC2_IDLE_INSTANCE, ...EC2_RIGHTSIZING_FAMILY];

type Metadata = Record<string, unknown>;
const isRecord = (value: unknown): value is Metadata => typeof value === 'object' && value !== null && !Array.isArray(value);
const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

export type Ec2FindingCategory = 'idle' | 'over_provisioned';

export interface Ec2FindingFingerprint {
  category: Ec2FindingCategory;
  instance_type: string | null;
  /** Over-provisioned only: the type AWS recommends. */
  recommended_type: string | null;
  /** Of AWS's evidence and figures. Never compared by changeSince: a different figure reopens nothing. */
  evidence_hash: string;
}

export interface Ec2ServerIdentity {
  aws_account_id: string;
  identity: string;
  fingerprint: Ec2FindingFingerprint;
}

/** What a finding says about its instance, read from the finding itself. */
export function fingerprintOf(issue: string, metadata: unknown): Ec2FindingFingerprint {
  const stored = isRecord(metadata) ? metadata : {};
  const rightsizing = isRecord(stored[EC2_RIGHTSIZING_KEY]) ? stored[EC2_RIGHTSIZING_KEY] : {};
  const recommendation = isRecord(rightsizing.aws_recommendation) ? rightsizing.aws_recommendation : {};
  const overProvisioned = issue === ISSUE_EC2_RIGHTSIZING;
  const evidence = [
    rightsizing.aws_evidence, recommendation, rightsizing.aws_compute_optimizer_estimate, stored[AWS_IDLE_ESTIMATE_KEY], stored[AWS_RIGHTSIZING_SIGNAL_KEY],
  ].map((part) => part ?? null);
  return {
    category: overProvisioned ? 'over_provisioned' : 'idle',
    instance_type: textOrNull(stored.instance_type),
    recommended_type: overProvisioned ? textOrNull(recommendation.recommended_instance_type) : null,
    evidence_hash: createHash('sha256').update(JSON.stringify(evidence)).digest('hex'),
  };
}

/** The finding with its full server identity. A finding that carries no account (Idle Instance without AWS's signal) is returned as it is. */
export function withServerIdentity<T extends { issue: string; resourceId: string; metadata?: Record<string, any> }>(finding: T, region: string): T {
  const accountId = accountIn(finding.metadata);
  if (accountId === null) return finding;
  const identity: Ec2ServerIdentity = {
    aws_account_id: accountId,
    // EC2|account|region|instance
    identity: ec2ResourceIdentity(`${accountId}|${region}`, finding.resourceId),
    fingerprint: fingerprintOf(finding.issue, finding.metadata),
  };
  return { ...finding, metadata: { ...finding.metadata, [C4B_SERVER_IDENTITY_KEY]: identity } };
}

/** The AWS account a finding's evidence came from, or null when none is stored. */
export function accountIn(metadata: unknown): string | null {
  const identity = isRecord(metadata) ? metadata[C4B_SERVER_IDENTITY_KEY] : null;
  const accountId = isRecord(identity) ? identity.aws_account_id : null;
  return typeof accountId === 'string' && /^\d{12}$/.test(accountId) ? accountId : null;
}

/** The stored fingerprint, or null: a row without one is never matched. */
export function storedFingerprint(metadata: unknown): Ec2FindingFingerprint | null {
  if (accountIn(metadata) === null) return null;
  const { fingerprint } = (metadata as Metadata)[C4B_SERVER_IDENTITY_KEY] as Metadata;
  if (!isRecord(fingerprint) || (fingerprint.category !== 'idle' && fingerprint.category !== 'over_provisioned')) return null;
  return {
    category: fingerprint.category,
    instance_type: textOrNull(fingerprint.instance_type),
    recommended_type: textOrNull(fingerprint.recommended_type),
    evidence_hash: textOrNull(fingerprint.evidence_hash) ?? '',
  };
}

export type Ec2ChangeKind = 'category' | 'instance_type' | 'recommended_type';

/**
 * The first of the three triggers that changed, or null. In this order, because a new category or
 * instance type usually brings a new recommendation with it. An unknown type is not a change.
 */
export function changeSince(was: Ec2FindingFingerprint, now: Ec2FindingFingerprint): { kind: Ec2ChangeKind; from: string } | null {
  if (was.category !== now.category) return { kind: 'category', from: was.category };
  for (const kind of ['instance_type', 'recommended_type'] as const) {
    const from = was[kind];
    if (from !== null && now[kind] !== null && from !== now[kind]) return { kind, from };
  }
  return null;
}

// ─── Matching a scan's findings to stored rows ──────────────────────────────

/** A stored row of one of the three forms: ACTIVE, or a decision whose occurrence is open. */
export interface StoredEc2Finding {
  id: string;
  issue: string;
  status: 'ACTIVE' | 'RESOLVED' | 'DISMISSED';
  createdAt: Date;
  metadata: unknown;
}

export interface Ec2FindingInput {
  issue: string;
  metadata?: Record<string, any>;
}

export type Ec2Verdict =
  /** An open decision still answers it: stored under `issue`, which can be another form's. */
  | { kind: 'hidden'; status: 'RESOLVED' | 'DISMISSED'; issue: string; metadata: Record<string, any> }
  /** It goes in; `ended` are the decisions a trigger overtook. */
  | { kind: 'show'; ended: string[]; metadata: Record<string, any> };

/** The snapshot the card's "Back after you dismissed it" line is written from. */
interface Reopened { kind: Ec2ChangeKind; from: string; at: string }

function reopenedIn(metadata: unknown): Reopened | null {
  const rightsizing = isRecord(metadata) ? metadata[EC2_RIGHTSIZING_KEY] : null;
  const reopened = isRecord(rightsizing) ? rightsizing.reopened : null;
  if (!isRecord(reopened)) return null;
  const { kind, from, at } = reopened;
  return (kind === 'category' || kind === 'instance_type' || kind === 'recommended_type') && typeof from === 'string' && typeof at === 'string'
    ? { kind, from, at } : null;
}

/** When the finding was first found: what its row says, else when that row was written. */
function firstFound(row: StoredEc2Finding): string {
  const rightsizing = isRecord(row.metadata) ? row.metadata[EC2_RIGHTSIZING_KEY] : null;
  const stored = isRecord(rightsizing) ? rightsizing.first_found_at : null;
  return typeof stored === 'string' && !Number.isNaN(Date.parse(stored)) ? stored : row.createdAt.toISOString();
}

/**
 * What happens to one finding, given its instance's stored rows OF THE SAME AWS ACCOUNT, newest
 * decision first (and "Idle Instance" rows that store no account, which only that same form may
 * match: today's rule). The caller never passes another account's rows.
 */
export function judgeAgainstStored(finding: Ec2FindingInput, rows: readonly StoredEc2Finding[]): Ec2Verdict {
  const now = fingerprintOf(finding.issue, finding.metadata);
  const applicable = rows.filter((row) =>
    storedFingerprint(row.metadata) !== null
    || (finding.issue === ISSUE_EC2_IDLE_INSTANCE && row.issue === ISSUE_EC2_IDLE_INSTANCE && accountIn(row.metadata) === null));
  const decisions = applicable.filter((row) => row.status !== 'ACTIVE');
  const newest = decisions[0];
  const was = newest ? storedFingerprint(newest.metadata) : null;
  const change = was ? changeSince(was, now) : null;

  // Only the rightsizing family's own findings carry the dates and the reopened line.
  const metadata = finding.metadata ?? {};
  const rightsizing = metadata[EC2_RIGHTSIZING_KEY];
  const dated = (reopened: Reopened | null): Record<string, any> => {
    if (!EC2_RIGHTSIZING_FAMILY.includes(finding.issue) || !isRecord(rightsizing)) return metadata;
    const foundNow = textOrNull(rightsizing.evaluated_at);
    const found = [...applicable.filter((row) => storedFingerprint(row.metadata) !== null).map(firstFound), ...(foundNow ? [foundNow] : [])]
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    return { ...metadata, [EC2_RIGHTSIZING_KEY]: { ...rightsizing, ...(found ? { first_found_at: found } : {}), ...(reopened ? { reopened } : {}) } };
  };

  if (newest && newest.status !== 'ACTIVE' && !change) {
    return { kind: 'hidden', status: newest.status, issue: newest.issue, metadata: dated(null) };
  }
  if (newest && change) {
    // "Back after you dismissed it: AWS now ...": only after a dismissal, and "was idle" only where AWS had said so.
    const awsSaidSo = change.kind !== 'category' || newest.issue !== ISSUE_EC2_IDLE_INSTANCE
      || (isRecord(newest.metadata) && AWS_IDLE_ESTIMATE_KEY in newest.metadata);
    const at = isRecord(rightsizing) ? textOrNull(rightsizing.evaluated_at) : null;
    const line = newest.status === 'DISMISSED' && awsSaidSo && at ? { ...change, at } : null;
    return { kind: 'show', ended: decisions.map((row) => row.id), metadata: dated(line) };
  }
  // Still open since an earlier reopen: the line stays while what it says has changed is still changed.
  const active = applicable.find((row) => row.status === 'ACTIVE');
  const earlier = active ? reopenedIn(active.metadata) : null;
  return { kind: 'show', ended: [], metadata: dated(earlier && now[earlier.kind] !== null && now[earlier.kind] !== earlier.from ? earlier : null) };
}
