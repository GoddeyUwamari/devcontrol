/**
 * The policy-set compare (AWS connect PR D1, CP-D4, CP-D8, D1-D8): which
 * policies the connected role has, against the recommended set the Connect
 * page shows (SecurityAudit, job-function/ViewOnlyAccess and the inline
 * DevControlReadExtras in lib/aws/customer-role-inline-policy.json).
 *
 * Three IAM reads on the role itself, all read-only and granted by
 * SecurityAudit (the two List calls also by ViewOnlyAccess); none is in the
 * inline policy's Deny (connect-d1-step1.md §3). No policy simulation, and
 * nothing here can see service control policies or permission boundaries.
 *
 * The only module that constructs these IAM commands. GetRolePolicy's
 * document is compared in memory and dropped: it is never stored, logged or
 * returned; the result holds fixed verdicts, AWS-managed policy names (public)
 * and counts only. Inline policy names and customer-managed policy ARNs are
 * the customer's own and are only counted.
 *
 * Version-aware (Compute Optimizer PR-1): role contract v2 adds a second inline
 * policy, DevControlComputeOptimizerRead (lib/aws/customer-role-co-policy.json),
 * and leaves DevControlReadExtras unchanged. The compare gives it its own verdict
 * and derives the role's contract (roleContractVersion), so a v1 role reads
 * "contract 1, Compute Optimizer policy missing", never "differs".
 *
 * Role contract v2 has a third inline policy, DevControlDenyExtras
 * (lib/aws/customer-role-deny-extras-policy.json; founder rulings on Q5, Dec 7). The
 * contract is read from one manifest of the three (ROLE_CONTRACT_MANIFEST), never
 * from how many policies a role has: v2 only when all three match, v1 only when
 * DevControlReadExtras matches and both others are missing. Anything else keeps
 * each policy's own verdict. Neither v2 policy counts as "another inline policy".
 *
 * PR-1b part 2 (Option B, Dec 9): the offered contract (OFFERED_ROLE_CONTRACT, the current
 * template's; 1 today) is kept apart from the contracts a role may validly implement
 * (SUPPORTED_ROLE_CONTRACTS, 1 and 2). contractStatusOf says, from the verdicts alone,
 * whether a role is current, supported, partial, differs, capable or unknown; only the
 * backend decides it, and the Connect page shows it through the per-policy lines only.
 * A refused or failed GetRolePolicy now keeps its cause ('denied' | 'failed').
 */
import { createHash } from 'crypto';
import { GetRolePolicyCommand, ListAttachedRolePoliciesCommand, ListRolePoliciesCommand } from '@aws-sdk/client-iam';
// A copy of lib/aws/customer-role-inline-policy.json (the backend builds from src/ only);
// connect-policy-compare.test.ts fails unless the two are identical.
import CUSTOMER_ROLE_INLINE_POLICY from '../config/customer-role-inline-policy.json';
// A copy of lib/aws/customer-role-co-policy.json; connect-policy-compare.test.ts fails unless identical.
import CUSTOMER_ROLE_CO_POLICY from '../config/customer-role-co-policy.json';
// A copy of lib/aws/customer-role-deny-extras-policy.json; connect-policy-compare.test.ts fails unless identical.
import CUSTOMER_ROLE_DENY_EXTRAS_POLICY from '../config/customer-role-deny-extras-policy.json';
import { OFFERED_ROLE_CONTRACT, type RoleContract } from './customer-role-template';

export const SECURITY_AUDIT_ARN = 'arn:aws:iam::aws:policy/SecurityAudit';
export const VIEW_ONLY_ACCESS_ARN = 'arn:aws:iam::aws:policy/job-function/ViewOnlyAccess';
export const READ_ONLY_ACCESS_ARN = 'arn:aws:iam::aws:policy/ReadOnlyAccess';
export const READ_EXTRAS_POLICY_NAME = 'DevControlReadExtras';
/** Role contract v2's second inline policy. */
export const COMPUTE_OPTIMIZER_POLICY_NAME = 'DevControlComputeOptimizerRead';
/** Role contract v2's third inline policy: explicit Denies on top of the managed policies. */
export const DENY_EXTRAS_POLICY_NAME = 'DevControlDenyExtras';
const AWS_MANAGED_PREFIX = 'arn:aws:iam::aws:policy/';

/** At most this many pages per listing: a role holds at most 20 managed policies [U2]. */
export const MAX_PAGES = 3;
const PAGE_SIZE = 100;

/**
 * The role contracts a connected role may validly implement (Option B): v1 stays valid
 * with no prompt after v2 is offered, and v2 is valid while v1 is still offered. Which
 * one new connections get is OFFERED_ROLE_CONTRACT (customer-role-template.ts).
 */
export const SUPPORTED_ROLE_CONTRACTS: readonly RoleContract[] = [1, 2];

export type ReadExtrasVerdict = 'matches' | 'differs' | 'missing' | 'unreadable';
export type ComputeOptimizerReadVerdict = ReadExtrasVerdict;
export type DenyExtrasVerdict = ReadExtrasVerdict;
/** One inline policy's verdict in the compare. */
export type InlinePolicyVerdict = ReadExtrasVerdict;

/** Every inline policy any role contract defines, in the order the compare reads them. */
export const ROLE_CONTRACT_POLICIES = [READ_EXTRAS_POLICY_NAME, COMPUTE_OPTIMIZER_POLICY_NAME, DENY_EXTRAS_POLICY_NAME] as const;
export type RoleContractPolicyName = (typeof ROLE_CONTRACT_POLICIES)[number];

/**
 * The role contract manifest: which of ROLE_CONTRACT_POLICIES each contract has. A role
 * implements contract N when every policy listed for N matches and every other policy
 * in ROLE_CONTRACT_POLICIES is missing. Its canonical form (roleContractManifest) is
 * pinned by a test for each version.
 */
export const ROLE_CONTRACT_MANIFEST: Readonly<Record<1 | 2, readonly RoleContractPolicyName[]>> = {
  1: [READ_EXTRAS_POLICY_NAME],
  2: [READ_EXTRAS_POLICY_NAME, COMPUTE_OPTIMIZER_POLICY_NAME, DENY_EXTRAS_POLICY_NAME],
};

/**
 * The contract the role itself implements, from its inline policies and the manifest:
 *   2           all three of ROLE_CONTRACT_MANIFEST[2] match;
 *   'capable'   not 2, but ReadOnlyAccess is attached: it grants the Compute
 *               Optimizer reads. Never reported as v2;
 *   'unknown'   the compare, or any of the three inline policies, could not be read;
 *   1           DevControlReadExtras matches, DevControlComputeOptimizerRead and
 *               DevControlDenyExtras are both missing;
 *   'none'      anything else (a policy differs, DevControlReadExtras is missing, or
 *               only some of the v2 policies are there): the per-policy verdicts say which.
 * Only the inline policies decide it; the managed policies keep their own verdicts.
 */
export type RoleContractVersion = 1 | 2 | 'capable' | 'unknown' | 'none';

/**
 * The role's standing against what DevControl offers, decided here and nowhere else:
 *   'current'    it implements the offered contract;
 *   'supported'  it implements another supported contract (a v1 role once v2 is offered,
 *                or a v2 role while v1 is): valid, never "outdated", no prompt;
 *   'partial'    DevControlReadExtras matches and exactly one of the two v2 policies
 *                matches, the other missing (a role part-way to v2);
 *   'differs'    any of the three policies differs, or DevControlReadExtras is missing;
 *   'capable'    ReadOnlyAccess is attached and the role is not v2;
 *   'unknown'    the compare, or one of the three inline policies, could not be read,
 *                or a saved compare lacks a verdict (savedContractStatus).
 */
export type RoleContractStatus = 'current' | 'supported' | 'partial' | 'differs' | 'capable' | 'unknown';
export const ROLE_CONTRACT_STATUSES: readonly RoleContractStatus[] = ['current', 'supported', 'partial', 'differs', 'capable', 'unknown'];

/** Why GetRolePolicy gave no document: AWS refused it, or it failed or timed out. */
export type UnreadableCause = 'denied' | 'failed';
/** The verdict fields of the three contract policies, in ROLE_CONTRACT_POLICIES order. */
export const INLINE_VERDICT_FIELDS = ['readExtras', 'computeOptimizerRead', 'denyExtras'] as const;
export type InlineVerdictField = (typeof INLINE_VERDICT_FIELDS)[number];
const INLINE_VERDICTS: readonly InlinePolicyVerdict[] = ['matches', 'differs', 'missing', 'unreadable'];
const isInlineVerdict = (v: unknown): v is InlinePolicyVerdict => typeof v === 'string' && (INLINE_VERDICTS as readonly string[]).includes(v);

export type PolicyCompareResult =
  | {
      unreadable: false;
      securityAudit: 'attached' | 'missing';
      viewOnlyAccess: 'attached' | 'missing';
      readExtras: ReadExtrasVerdict;
      readOnlyAccess: boolean;
      /** Other AWS-managed policies attached, by name (public names). */
      otherAwsManaged: string[];
      /** Customer-managed policies and inline policies other than the ROLE_CONTRACT_POLICIES. */
      otherCount: number;
      /**
       * The OFFERED contract at compare time (OFFERED_ROLE_CONTRACT); saved as policy_contract_version.
       * Not the role's contract: under an offered v2 a v1 role is saved with 2 here. Nothing may read
       * "outdated" from it; the role's own contract is roleContractVersion, its standing contractStatusOf.
       */
      contractVersion: number;
      /** Absent on compares saved before role contract v2 existed. */
      computeOptimizerRead?: ComputeOptimizerReadVerdict;
      /** Absent on compares saved before DevControlDenyExtras existed. */
      denyExtras?: DenyExtrasVerdict;
      /** Absent on compares saved before role contract v2 existed. Never trusted when read back: savedRoleContractVersion recomputes it. */
      roleContractVersion?: RoleContractVersion;
      /** For each verdict that is 'unreadable', why (PR-1b part 2, B5). Absent on older compares. */
      unreadableCause?: Partial<Record<InlineVerdictField, UnreadableCause>>;
    }
  | { unreadable: true; contractVersion: number; roleContractVersion?: RoleContractVersion };

/** A client that can send one IAM command. */
export type IamSender = { send: (command: any, options?: { abortSignal?: AbortSignal }) => Promise<any> };

/** The role name the IAM API takes: the last segment of the role ARN (a path is not part of it). */
export function roleNameOf(roleArn: string): string | null {
  const match = /^arn:aws:iam::\d{12}:role\/(?:.*\/)?([\w+=,.@-]+)$/.exec(roleArn);
  return match ? match[1] : null;
}

type Statement = { effect: string; actions: string[]; notActions: string[]; resources: string[]; notResources: string[]; condition: string };

const asList = (v: unknown): string[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);

/** A key-sorted JSON rendering, for comparing Condition blocks. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object).sort().map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * A policy document in a canonical form: statements in a fixed order, actions
 * lower-cased and sorted, a string equal to a one-element list, Sid ignored.
 * Null when the document is not a policy (not JSON, no Statement list).
 */
export function canonicalPolicy(document: unknown): string | null {
  if (!document || typeof document !== 'object') return null;
  const raw = (document as { Statement?: unknown }).Statement;
  const statements = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : null;
  if (!statements) return null;
  const canon: Statement[] = [];
  for (const s of statements) {
    if (!s || typeof s !== 'object') return null;
    const st = s as Record<string, unknown>;
    canon.push({
      effect: String(st.Effect ?? ''),
      actions: asList(st.Action).map((a) => a.toLowerCase()).sort(),
      notActions: asList(st.NotAction).map((a) => a.toLowerCase()).sort(),
      resources: asList(st.Resource).sort(),
      notResources: asList(st.NotResource).sort(),
      condition: stableJson(st.Condition ?? null),
    });
  }
  return JSON.stringify(canon.map((c) => JSON.stringify(c)).sort());
}

/** The recommended DevControlReadExtras for `accountId`, canonical. */
export function expectedReadExtras(accountId: string): string {
  const doc = JSON.parse(JSON.stringify(CUSTOMER_ROLE_INLINE_POLICY).split('<ACCOUNT_ID>').join(accountId));
  return canonicalPolicy(doc)!;
}

/** SHA-256 of the canonical DevControlReadExtras (placeholder kept), pinned by a test to role contract v1 (unchanged in v2). */
export function contractFingerprint(): string {
  return createHash('sha256').update(canonicalPolicy(CUSTOMER_ROLE_INLINE_POLICY)!).digest('hex');
}

/** The recommended DevControlComputeOptimizerRead, canonical. It names no account. */
export function expectedComputeOptimizerPolicy(): string {
  return canonicalPolicy(CUSTOMER_ROLE_CO_POLICY)!;
}

/** SHA-256 of the canonical DevControlComputeOptimizerRead, pinned by a test to role contract v2. */
export function computeOptimizerPolicyFingerprint(): string {
  return createHash('sha256').update(expectedComputeOptimizerPolicy()).digest('hex');
}

/** The recommended DevControlDenyExtras, canonical. It names no account. */
export function expectedDenyExtrasPolicy(): string {
  return canonicalPolicy(CUSTOMER_ROLE_DENY_EXTRAS_POLICY)!;
}

/** SHA-256 of the canonical DevControlDenyExtras, pinned by a test to role contract v2. */
export function denyExtrasPolicyFingerprint(): string {
  return createHash('sha256').update(expectedDenyExtrasPolicy()).digest('hex');
}

/** Each contract policy's canonical form; DevControlReadExtras keeps its <ACCOUNT_ID> placeholder. */
const CANONICAL_CONTRACT_POLICY: Readonly<Record<RoleContractPolicyName, () => string>> = {
  [READ_EXTRAS_POLICY_NAME]: () => canonicalPolicy(CUSTOMER_ROLE_INLINE_POLICY)!,
  [COMPUTE_OPTIMIZER_POLICY_NAME]: expectedComputeOptimizerPolicy,
  [DENY_EXTRAS_POLICY_NAME]: expectedDenyExtrasPolicy,
};

/**
 * The canonical manifest of a role contract: every policy in ROLE_CONTRACT_POLICIES with
 * its canonical document, or null where the contract does not have it.
 */
export function roleContractManifest(version: 1 | 2): string {
  return JSON.stringify(ROLE_CONTRACT_POLICIES.map((name) => [name, ROLE_CONTRACT_MANIFEST[version].includes(name) ? CANONICAL_CONTRACT_POLICY[name]() : null]));
}

/** SHA-256 of roleContractManifest(version), pinned by a test for each version. */
export function roleContractFingerprint(version: 1 | 2): string {
  return createHash('sha256').update(roleContractManifest(version)).digest('hex');
}

/** GetRolePolicy returns the document URL-encoded. Null when it does not parse. */
export function parsePolicyDocument(encoded: unknown): unknown | null {
  if (typeof encoded !== 'string') return null;
  try {
    return JSON.parse(decodeURIComponent(encoded));
  } catch {
    try {
      return JSON.parse(encoded);
    } catch {
      return null;
    }
  }
}

/** Whether the inline document matches the contract for `accountId`. Only the verdict leaves this function. */
export function readExtrasVerdict(encodedDocument: unknown, accountId: string): 'matches' | 'differs' {
  const canonical = canonicalPolicy(parsePolicyDocument(encodedDocument));
  return canonical !== null && canonical === expectedReadExtras(accountId) ? 'matches' : 'differs';
}

/** Whether the inline document matches DevControlComputeOptimizerRead. Only the verdict leaves this function. */
export function computeOptimizerReadVerdict(encodedDocument: unknown): 'matches' | 'differs' {
  const canonical = canonicalPolicy(parsePolicyDocument(encodedDocument));
  return canonical !== null && canonical === expectedComputeOptimizerPolicy() ? 'matches' : 'differs';
}

/** Whether the inline document matches DevControlDenyExtras. Only the verdict leaves this function. */
export function denyExtrasVerdict(encodedDocument: unknown): 'matches' | 'differs' {
  const canonical = canonicalPolicy(parsePolicyDocument(encodedDocument));
  return canonical !== null && canonical === expectedDenyExtrasPolicy() ? 'matches' : 'differs';
}

/** The role's contract from the compare's verdicts and the manifest (see RoleContractVersion). */
export function roleContractVersionOf(verdicts: {
  readExtras: ReadExtrasVerdict;
  computeOptimizerRead: ComputeOptimizerReadVerdict;
  denyExtras: DenyExtrasVerdict;
  readOnlyAccess: boolean;
}): RoleContractVersion {
  const byName: Record<RoleContractPolicyName, InlinePolicyVerdict> = {
    [READ_EXTRAS_POLICY_NAME]: verdicts.readExtras,
    [COMPUTE_OPTIMIZER_POLICY_NAME]: verdicts.computeOptimizerRead,
    [DENY_EXTRAS_POLICY_NAME]: verdicts.denyExtras,
  };
  const implements_ = (version: 1 | 2) =>
    ROLE_CONTRACT_POLICIES.every((name) => byName[name] === (ROLE_CONTRACT_MANIFEST[version].includes(name) ? 'matches' : 'missing'));
  if (implements_(2)) return 2;
  if (verdicts.readOnlyAccess) return 'capable';
  if (ROLE_CONTRACT_POLICIES.some((name) => byName[name] === 'unreadable')) return 'unknown';
  if (implements_(1)) return 1;
  return 'none';
}

/**
 * The role's standing (RoleContractStatus) from the compare's verdicts, against `offered`
 * (OFFERED_ROLE_CONTRACT unless a test simulates another).
 */
export function contractStatusOf(
  verdicts: { readExtras: ReadExtrasVerdict; computeOptimizerRead: ComputeOptimizerReadVerdict; denyExtras: DenyExtrasVerdict; readOnlyAccess: boolean },
  offered: RoleContract = OFFERED_ROLE_CONTRACT
): RoleContractStatus {
  const contract = roleContractVersionOf(verdicts);
  if (contract === offered) return 'current';
  if (contract === 1 || contract === 2) return SUPPORTED_ROLE_CONTRACTS.includes(contract) ? 'supported' : 'unknown';
  if (contract === 'capable' || contract === 'unknown') return contract;
  // 'none': no policy is unreadable here (that is 'unknown'), so it is either a policy that
  // differs or a missing DevControlReadExtras, or exactly one v2 policy matching beside it.
  const policies = [verdicts.readExtras, verdicts.computeOptimizerRead, verdicts.denyExtras];
  return verdicts.readExtras !== 'matches' || policies.includes('differs') ? 'differs' : 'partial';
}

/** A saved compare's three inline verdicts, only when all three are saved with a known value. */
function savedVerdicts(saved: PolicyCompareResult | null | undefined) {
  if (!saved || saved.unreadable !== false) return null;
  const { readExtras, computeOptimizerRead, denyExtras } = saved as Record<string, unknown>;
  if (!isInlineVerdict(readExtras) || !isInlineVerdict(computeOptimizerRead) || !isInlineVerdict(denyExtras)) return null;
  return { readExtras, computeOptimizerRead, denyExtras, readOnlyAccess: saved.readOnlyAccess === true };
}

/**
 * A saved compare's role contract, RECOMPUTED from its saved verdicts with today's manifest
 * (PR-1b part 2, B3): the stored roleContractVersion is never trusted, because older code
 * wrote it under older rules (#416 saved "2" for a role without DevControlDenyExtras).
 * 'unknown' unless all three verdict fields are saved.
 */
export function savedRoleContractVersion(saved: PolicyCompareResult | null | undefined): RoleContractVersion {
  const verdicts = savedVerdicts(saved);
  return verdicts ? roleContractVersionOf(verdicts) : 'unknown';
}

/** A saved compare's standing against `offered`, recomputed like savedRoleContractVersion. */
export function savedContractStatus(saved: PolicyCompareResult | null | undefined, offered: RoleContract = OFFERED_ROLE_CONTRACT): RoleContractStatus {
  const verdicts = savedVerdicts(saved);
  return verdicts ? contractStatusOf(verdicts, offered) : 'unknown';
}

/**
 * Whether DevControl may call AWS Compute Optimizer for this role (Compute Optimizer PR-2,
 * founder ruling D2 on N-3): the ONE place that decides it, from a compare (a saved one or a
 * fresh one), recomputed from its verdicts like savedRoleContractVersion (B3: never the stored
 * roleContractVersion or policy_contract_version).
 *   'call'             v2-ready: the role implements contract 2 (so the Compute Optimizer inline
 *                      policy matches) AND both SecurityAudit and ViewOnlyAccess are attached
 *                      (GetEC2InstanceRecommendations needs ec2:DescribeInstances, which v2 gets
 *                      only from the managed policies);
 *   'update_required'  a known v1 role (contract 1) with both managed policies attached: no call,
 *                      served as "update required" data (D3, Option B);
 *   'unknown_role'     no usable compare: none, unreadable, or one lacking a verdict (D3: no call);
 *                      and any compare with an inline policy that could not be read (timeout,
 *                      AccessDenied, any read error), whatever else is attached: unknown evidence
 *                      is "Couldn't check" (D7), never "policies incomplete" (PR-2 fix round, L-1:
 *                      ReadOnlyAccess no longer turns an unreadable inline policy into not_capable);
 *   'not_capable'      anything else, with no call: a managed policy missing, a policy that
 *                      differs, a role part-way to v2, or ReadOnlyAccess without the v2 inline
 *                      policies, every inline policy read (D2: "anything else is not v2-ready").
 */
export type ComputeOptimizerCallDecision = 'call' | 'update_required' | 'not_capable' | 'unknown_role';
export const COMPUTE_OPTIMIZER_CALL_DECISIONS: readonly ComputeOptimizerCallDecision[] = ['call', 'update_required', 'not_capable', 'unknown_role'];

export function computeOptimizerCallDecision(compare: PolicyCompareResult | null | undefined): ComputeOptimizerCallDecision {
  const verdicts = savedVerdicts(compare);
  if (!compare || compare.unreadable !== false || !verdicts) return 'unknown_role';
  // L-1 (D7): checked before the contract, because roleContractVersionOf answers 'capable' for
  // ReadOnlyAccess before it looks for an unreadable verdict.
  if ([verdicts.readExtras, verdicts.computeOptimizerRead, verdicts.denyExtras].includes('unreadable')) return 'unknown_role';
  const contract = roleContractVersionOf(verdicts);
  if (contract === 'unknown') return 'unknown_role';
  const managed = compare.securityAudit === 'attached' && compare.viewOnlyAccess === 'attached';
  if (contract === 2) return managed ? 'call' : 'not_capable';
  if (contract === 1) return managed ? 'update_required' : 'not_capable';
  return 'not_capable';
}

/**
 * The role as the Compute Optimizer decision saw it: the recomputed contract and the three
 * managed-policy facts, fixed words only (no name, ARN or ID). An AccessDenied hold (D5) ends
 * when it changes ("until the role version changes").
 */
export function computeOptimizerRoleKey(compare: PolicyCompareResult | null | undefined): string {
  if (!compare || compare.unreadable !== false || !savedVerdicts(compare)) return 'unknown';
  return [
    `contract:${savedRoleContractVersion(compare)}`,
    `sa:${compare.securityAudit === 'attached' ? 1 : 0}`,
    `voa:${compare.viewOnlyAccess === 'attached' ? 1 : 0}`,
    `roa:${compare.readOnlyAccess === true ? 1 : 0}`,
  ].join(';');
}

/** A saved compare's unreadable causes: known causes, and only for verdicts that are 'unreadable'. */
export function savedUnreadableCause(saved: PolicyCompareResult | null | undefined): Partial<Record<InlineVerdictField, UnreadableCause>> {
  if (!saved || saved.unreadable !== false) return {};
  const causes = (saved.unreadableCause ?? {}) as Record<string, unknown>;
  const out: Partial<Record<InlineVerdictField, UnreadableCause>> = {};
  for (const field of INLINE_VERDICT_FIELDS) {
    const cause = causes[field];
    if ((saved as Record<string, unknown>)[field] === 'unreadable' && (cause === 'denied' || cause === 'failed')) out[field] = cause;
  }
  return out;
}

class PageCapExceeded extends Error {}

async function listAll<T>(fetchPage: (marker: string | undefined) => Promise<{ items: T[]; truncated: boolean; marker?: string }>): Promise<T[]> {
  const all: T[] = [];
  let marker: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await fetchPage(marker);
    all.push(...result.items);
    if (!result.truncated || !result.marker) return all;
    marker = result.marker;
  }
  throw new PageCapExceeded('listing exceeded its page cap');
}

/** Error names AWS uses for "your permissions do not allow this" (the probes' narrow rule). */
const DENIED = new Set(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation']);
const isDenied = (error: unknown) => {
  const e = (error ?? {}) as { name?: unknown; Code?: unknown };
  return [e.name, e.Code].some((n) => typeof n === 'string' && DENIED.has(n));
};

/** Each call is cancelled after this long; the IAM client is built with maxAttempts 1. */
export const COMPARE_CALL_TIMEOUT_MS = 5_000;

async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Object.assign(new Error(`IAM call exceeded ${timeoutMs} ms`), { name: 'TimeoutError' }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Compares the role's policies with the recommended set. Never throws: any
 * failure to list the role's policies is `unreadable`; a refused or failed read
 * of DevControlReadExtras alone is readExtras `unreadable`. `context` names the
 * caller in logs (no secret); errors are logged by name only.
 */
export async function compareRolePolicies(params: {
  iam: IamSender;
  roleArn: string;
  accountId: string;
  context: string;
  timeoutMs?: number;
}): Promise<PolicyCompareResult> {
  const timeoutMs = params.timeoutMs ?? COMPARE_CALL_TIMEOUT_MS;
  const unreadable: PolicyCompareResult = { unreadable: true, contractVersion: OFFERED_ROLE_CONTRACT, roleContractVersion: 'unknown' };
  const roleName = roleNameOf(params.roleArn);
  if (!roleName || !/^\d{12}$/.test(params.accountId)) return unreadable;
  const send = (command: unknown) => withTimeout((signal) => params.iam.send(command, { abortSignal: signal }), timeoutMs);
  const logFailure = (what: string, error: unknown): UnreadableCause => {
    const name = (error as { name?: unknown } | null)?.name;
    const cause: UnreadableCause = isDenied(error) ? 'denied' : 'failed';
    console.warn(`[Policy compare] ${what}: ${cause} (${typeof name === 'string' ? name.slice(0, 64) : 'unknown error'}) for ${params.context}`);
    return cause;
  };
  // B5: why each unreadable policy was unreadable ('failed' also covers the 5 s timeout).
  const unreadableCause: Partial<Record<InlineVerdictField, UnreadableCause>> = {};

  let attachedArns: string[];
  let inlineNames: string[];
  try {
    attachedArns = await listAll<string>(async (marker) => {
      const page = await send(new ListAttachedRolePoliciesCommand({ RoleName: roleName, Marker: marker, MaxItems: PAGE_SIZE }));
      return {
        items: (page?.AttachedPolicies ?? []).map((p: { PolicyArn?: string }) => String(p?.PolicyArn ?? '')),
        truncated: page?.IsTruncated === true,
        marker: page?.Marker,
      };
    });
    inlineNames = await listAll<string>(async (marker) => {
      const page = await send(new ListRolePoliciesCommand({ RoleName: roleName, Marker: marker, MaxItems: PAGE_SIZE }));
      return { items: (page?.PolicyNames ?? []).map(String), truncated: page?.IsTruncated === true, marker: page?.Marker };
    });
  } catch (error: unknown) {
    logFailure('listing the role policies', error);
    return unreadable;
  }

  let readExtras: ReadExtrasVerdict = 'missing';
  if (inlineNames.includes(READ_EXTRAS_POLICY_NAME)) {
    try {
      const policy = await send(new GetRolePolicyCommand({ RoleName: roleName, PolicyName: READ_EXTRAS_POLICY_NAME }));
      readExtras = readExtrasVerdict(policy?.PolicyDocument, params.accountId);
    } catch (error: unknown) {
      unreadableCause.readExtras = logFailure('reading DevControlReadExtras', error);
      readExtras = 'unreadable';
    }
  }

  let computeOptimizerRead: ComputeOptimizerReadVerdict = 'missing';
  if (inlineNames.includes(COMPUTE_OPTIMIZER_POLICY_NAME)) {
    try {
      const policy = await send(new GetRolePolicyCommand({ RoleName: roleName, PolicyName: COMPUTE_OPTIMIZER_POLICY_NAME }));
      computeOptimizerRead = computeOptimizerReadVerdict(policy?.PolicyDocument);
    } catch (error: unknown) {
      unreadableCause.computeOptimizerRead = logFailure('reading DevControlComputeOptimizerRead', error);
      computeOptimizerRead = 'unreadable';
    }
  }

  // Read only when the role lists it, so a v1 role makes the same three IAM calls as before.
  let denyExtras: DenyExtrasVerdict = 'missing';
  if (inlineNames.includes(DENY_EXTRAS_POLICY_NAME)) {
    try {
      const policy = await send(new GetRolePolicyCommand({ RoleName: roleName, PolicyName: DENY_EXTRAS_POLICY_NAME }));
      denyExtras = denyExtrasVerdict(policy?.PolicyDocument);
    } catch (error: unknown) {
      unreadableCause.denyExtras = logFailure('reading DevControlDenyExtras', error);
      denyExtras = 'unreadable';
    }
  }

  const known = new Set([SECURITY_AUDIT_ARN, VIEW_ONLY_ACCESS_ARN, READ_ONLY_ACCESS_ARN]);
  const otherManaged = attachedArns.filter((arn) => !known.has(arn));
  const otherAwsManaged = otherManaged
    .filter((arn) => arn.startsWith(AWS_MANAGED_PREFIX))
    .map((arn) => arn.slice(arn.lastIndexOf('/') + 1))
    .filter((name) => /^[\w+=,.@-]{1,128}$/.test(name))
    .sort();
  // The contract's own inline policies are never "other" (founder ruling, Q5 Dec 7; PR-1 Q3 AC).
  const contractPolicies: ReadonlySet<string> = new Set(ROLE_CONTRACT_POLICIES);
  const otherCount = otherManaged.length - otherAwsManaged.length + inlineNames.filter((n) => !contractPolicies.has(n)).length;

  const readOnlyAccess = attachedArns.includes(READ_ONLY_ACCESS_ARN);
  return {
    unreadable: false,
    securityAudit: attachedArns.includes(SECURITY_AUDIT_ARN) ? 'attached' : 'missing',
    viewOnlyAccess: attachedArns.includes(VIEW_ONLY_ACCESS_ARN) ? 'attached' : 'missing',
    readExtras,
    readOnlyAccess,
    otherAwsManaged,
    otherCount,
    contractVersion: OFFERED_ROLE_CONTRACT,
    computeOptimizerRead,
    denyExtras,
    roleContractVersion: roleContractVersionOf({ readExtras, computeOptimizerRead, denyExtras, readOnlyAccess }),
    ...(Object.keys(unreadableCause).length > 0 ? { unreadableCause } : {}),
  };
}
