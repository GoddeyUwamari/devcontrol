/**
 * The one public mapper for cost findings (C4b-on ON-2; build plan §5 rule d, FD-2, FD-4).
 * Every endpoint that returns a cost_recommendations row, or anything taken from a stored
 * detection's metadata, passes it through here.
 *
 *   - metadata is an allow-list (config/cost-finding-metadata.ts): a key that isn't listed is
 *     dropped. c4b_server_identity and f1_default are never listed.
 *   - AWS's own evidence (aws_idle_estimate, aws_rightsizing_signal, and the figures inside
 *     ec2_rightsizing: founder ruling, Dec 24 2026) is served only while the
 *     EC2 rightsizing gate is on, the plan includes it, and the row was made from the AWS
 *     account that is connected now. Anything unknown (no stored account, no connection, a read
 *     that fails) omits it.
 *   - every other field, and the order of the keys, is untouched: a row with none of the
 *     C4b-on keys serializes exactly as it is stored.
 */
import { pool } from '../config/database';
import {
  AWS_ENRICHED_METADATA_KEYS,
  AWS_RIGHTSIZING_ESTIMATE_KEY,
  C4B_SERVER_IDENTITY_KEY,
  EC2_RIGHTSIZING_KEY,
  PUBLIC_METADATA_KEYS,
} from '../config/cost-finding-metadata';
import { findEligibleAwsAccount } from '../repositories/aws-accounts.repository';
import { parseAccountIdFromArn, parseAwsAccountId } from '../utils/awsAccountId';
import { rightsizingVisibleFor } from './cost-finding-visibility';

type Metadata = Record<string, unknown>;

/** What decides rule (d) for one organization at one moment. */
export interface CostFindingAudience {
  /** Gate on and the plan includes EC2 rightsizing. */
  rightsizingVisible: boolean;
  /** The connected AWS account's 12-digit id; null when there is none, or it can't be read. */
  connectedAwsAccountId: string | null;
}

/** Sees no AWS evidence. */
export const NO_AWS_EVIDENCE: CostFindingAudience = { rightsizingVisible: false, connectedAwsAccountId: null };

const isRecord = (value: unknown): value is Metadata => typeof value === 'object' && value !== null && !Array.isArray(value);
const has = (metadata: Metadata, key: string): boolean => Object.prototype.hasOwnProperty.call(metadata, key);

/** The account the row's evidence came from; null when it isn't stored (never matched then). */
function storedAwsAccountId(metadata: Metadata): string | null {
  const identity = metadata[C4B_SERVER_IDENTITY_KEY];
  const accountId = isRecord(identity) ? identity.aws_account_id : null;
  return typeof accountId === 'string' ? parseAwsAccountId(accountId) : null;
}

function servesAwsEvidence(metadata: Metadata, audience: CostFindingAudience): boolean {
  if (!audience.rightsizingVisible || audience.connectedAwsAccountId === null) return false;
  return storedAwsAccountId(metadata) === audience.connectedAwsAccountId;
}

/** Whether the row holds anything rule (d) decides. */
function carriesAwsEvidence(metadata: unknown): boolean {
  if (!isRecord(metadata)) return false;
  const rightsizing = metadata[EC2_RIGHTSIZING_KEY];
  return AWS_ENRICHED_METADATA_KEYS.some((key) => has(metadata, key)) || (isRecord(rightsizing) && has(rightsizing, AWS_RIGHTSIZING_ESTIMATE_KEY));
}

/** `ec2_rightsizing` without AWS's figures; any other value as it is. */
function withoutAwsFigures(key: string, value: unknown): unknown {
  if (key !== EC2_RIGHTSIZING_KEY || !isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([inner]) => inner !== AWS_RIGHTSIZING_ESTIMATE_KEY));
}

/** `metadata` as a response may carry it. Not an object (null: none recorded): returned as it is. */
export function publicCostMetadata<T>(metadata: T, audience: CostFindingAudience): T {
  if (!isRecord(metadata)) return metadata;
  const awsEvidence = servesAwsEvidence(metadata, audience);
  const served = Object.entries(metadata).filter(([key]) =>
    PUBLIC_METADATA_KEYS.has(key) || (awsEvidence && (AWS_ENRICHED_METADATA_KEYS as readonly string[]).includes(key))
  );
  return Object.fromEntries(awsEvidence ? served : served.map(([key, value]) => [key, withoutAwsFigures(key, value)])) as T;
}

/** The connected account's id, or null. A read that fails is logged by its name only: the message can name the account. */
async function connectedAwsAccountId(organizationId: string): Promise<string | null> {
  try {
    const account = await findEligibleAwsAccount(pool, organizationId);
    return (account && parseAccountIdFromArn(account.role_arn ?? '')) ?? null;
  } catch (error: unknown) {
    console.warn(`[CostRecommendations] connected AWS account unreadable for org ${organizationId} (${error instanceof Error ? error.name : 'unknown'}); AWS evidence is left out`);
    return null;
  }
}

/**
 * The organization's audience now. With the gate off, or a plan without it, the connection is not read.
 * `rightsizingVisible`: the caller's own rightsizingVisibleFor answer, when it has one, so the plan is
 * not read twice for one answer (ON-1: c4b-on-1-plan-gate.test.ts counts the reads).
 */
export async function costFindingAudience(organizationId: string, rightsizingVisible?: boolean): Promise<CostFindingAudience> {
  if (!(rightsizingVisible ?? (await rightsizingVisibleFor(organizationId)))) return NO_AWS_EVIDENCE;
  return { rightsizingVisible: true, connectedAwsAccountId: await connectedAwsAccountId(organizationId) };
}

/** Reads the plan (unless the caller has) and the connection only when a row carries AWS evidence. */
async function audienceFor(organizationId: string, rows: ReadonlyArray<{ metadata?: unknown }>, rightsizingVisible?: boolean): Promise<CostFindingAudience> {
  return rows.some(({ metadata }) => carriesAwsEvidence(metadata)) ? costFindingAudience(organizationId, rightsizingVisible) : NO_AWS_EVIDENCE;
}

/** The organization's own rows, as a response may carry them. `rightsizingVisible`: as costFindingAudience. */
export async function toPublicCostFindings<T extends { metadata?: unknown }>(organizationId: string, rows: T[], rightsizingVisible?: boolean): Promise<T[]> {
  const audience = await audienceFor(organizationId, rows, rightsizingVisible);
  // The spread keeps every column, and `metadata` in its place among them.
  return rows.map((row) => (isRecord(row.metadata) ? { ...row, metadata: publicCostMetadata(row.metadata, audience) } : row));
}

/** One row (or null, when an action found none). */
export async function toPublicCostFinding<T extends { metadata?: unknown }>(organizationId: string, row: T): Promise<T>;
export async function toPublicCostFinding<T extends { metadata?: unknown }>(organizationId: string, row: T | null): Promise<T | null>;
export async function toPublicCostFinding<T extends { metadata?: unknown }>(organizationId: string, row: T | null): Promise<T | null> {
  return row === null ? null : (await toPublicCostFindings(organizationId, [row]))[0];
}
