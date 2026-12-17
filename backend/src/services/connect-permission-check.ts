/**
 * The post-connect permission check: one cheap read-only call per capability
 * DevControl relies on, made with the temporary credentials of the connect
 * flow's own AssumeRole. It warns, it never blocks a connection.
 *
 * Each tested operation ends in exactly one of these states:
 *   verified      the call succeeded.
 *   denied        the call failed with an authorization error AWS attributes to
 *                 permissions (AccessDenied, AccessDeniedException,
 *                 UnauthorizedOperation). It may come from the role's policies,
 *                 a permission boundary, a service control policy or an explicit
 *                 deny: the error does not say which.
 *   not_verified  anything else: a timeout, throttling, a service not set up
 *                 (for example no Resource Explorer index or default view in the
 *                 home region: no Search is then made), a missing credential,
 *                 or any error that is not an authorization error.
 *   not_ready     ce:GetCostAndUsage only (Cost Explorer not-ready fix, F2/F5):
 *                 Cost Explorer isn't available for the account yet, never
 *                 enabled or its data not prepared (classifyCostExplorerError:
 *                 not_enabled or data_not_ready). Not a permission result: it
 *                 counts neither as passed nor as failed. The first successful
 *                 cost read for the connection turns it into verified
 *                 (cost-explorer-ready.ts, F4).
 *
 * The Cost Explorer probe is classified by classifyCostExplorerError (read
 * 'connect_check'), whose fail-safe keeps today's rule: a denial without AWS's
 * exact "not enabled" phrase is denied (F1). A `transient` failure (throttling, a
 * 5xx, a timeout, a network error) is not_verified with `cause: 'transient'`, so
 * the page can say AWS was busy; anything else is not_verified with no cause.
 *
 * It tests the operations listed in PERMISSION_CHECKS and nothing else. It is
 * not an inventory of the role's permissions: service control policies,
 * permission boundaries, resource policies and explicit denies cannot be
 * enumerated, and every other call DevControl makes is untested here. A
 * successful AssumeRole on its own is never reported as verified permissions.
 *
 * ce:GetCostAndUsage is billed by AWS at USD 0.01 per request to the customer's
 * account; this check makes one such request per connect.
 *
 * The Resource Explorer probe asks GetIndex and GetDefaultView before its Search.
 * When AWS refuses one of those two calls, the entry is still
 * resource-explorer-2:Search / denied, and `refusedAction` names the call AWS
 * refused. That call is granted by ViewOnlyAccess, not by the Search grant in
 * DevControlReadExtras (region-access PR 1 review N-1).
 *
 * No result carries an AWS message, ARN, account metadata or credential: only
 * the action name, its state and, for a refused prerequisite, that call's
 * action name. Errors are logged by name only (for Cost Explorer, with the kind
 * classifyCostExplorerError gave; never the AWS message it read).
 *
 * Optional capabilities (C4b, J-8): compute-optimizer:GetEnrollmentStatus, which
 * only role contract v2 grants, is probed only while the EC2 rightsizing gate is on
 * (isEc2RightsizingEnabled, the same gate as the scan's detector). The catalog rule
 * is planned, so today the gate is off: no Compute Optimizer client is built, no
 * Compute Optimizer call is made, and the capability reads `not_verified` (review
 * B-1), exactly as before Compute Optimizer PR-2. When the gate is on it is
 * reported apart from `checks`, in `optional`, and (PR-2) decided from the role's
 * policy compare, which runs beside the six checks and is awaited by this probe only
 * (computeOptimizerCallDecision, D2/D3):
 *   - a known v1 role is never called: `update_required` ("update required" data);
 *   - a role that is not v2-ready, or whose compare is unknown, is never called:
 *     `not_verified`;
 *   - a v2-ready role is called: `verified` with the enrollment value (active,
 *     active_not_ready, inactive, pending, failed), or `not_verified` when the call
 *     fails. An AccessDenied is "Couldn't check", never `update_required` (G-2, D7);
 *   - Check again bypasses DevControl's holds, except one left by AWS throttling (D5).
 * Never `denied` in `checks`, so the six-entry result, its count and the Connect
 * page's warnings are what they were, and the connection is never failed by it.
 * The probe is free (AWS Compute Optimizer has no charge for it), read-only, and
 * skipped (no call) in a region with no Compute Optimizer endpoint.
 */
import { EC2Client } from '@aws-sdk/client-ec2';
import { S3Client, ListBucketsCommand } from '@aws-sdk/client-s3';
import { LambdaClient, ListFunctionsCommand, type ListFunctionsCommandOutput } from '@aws-sdk/client-lambda';
import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { CostExplorerClient, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import { GetDefaultViewCommand, GetIndexCommand, ResourceExplorer2Client, SearchCommand } from '@aws-sdk/client-resource-explorer-2';
import { isUsableIndexState } from './resourceExplorer.service';
import type { TemporaryRoleCredentials } from './connect-role-check';
import { describeAccountRegions } from './region-list';
import { projectLambdaFunction } from './aws-response-projections';
import { ComputeOptimizerClient, GetEnrollmentStatusCommand } from '@aws-sdk/client-compute-optimizer';
import { classifyComputeOptimizerError, computeOptimizerAvailableIn, enrollmentValueOf } from './compute-optimizer-ec2-source';
import {
  computeOptimizerCallDecision,
  computeOptimizerRoleKey,
  type ComputeOptimizerCallDecision,
  type PolicyCompareResult,
} from './connect-policy-compare';
import {
  holdInForce,
  outcomeOfEnrollment,
  outcomeOfRead,
  outcomeWithoutCall,
  type ComputeOptimizerReadiness,
  type EnrollmentReadiness,
  type ReadinessOutcome,
  type StoredComputeOptimizerReadiness,
} from './compute-optimizer-readiness';
import { isEc2RightsizingEnabled } from '../config/ec2-rightsizing-rule';
import { classifyCostExplorerError, isCostExplorerNotReady, type CostExplorerErrorKind } from './cost-explorer-errors';

export type PermissionStatus = 'verified' | 'denied' | 'not_verified' | 'not_ready';

/** The one action that can be not_ready, or carry a not_verified cause (Cost Explorer not-ready fix). */
export const COST_EXPLORER_ACTION = 'ce:GetCostAndUsage';

/** Why a not_verified Cost Explorer entry could not be checked, when the page words it apart (F6). */
export type NotVerifiedCause = 'transient';

/** The IAM actions this check tests, in display order. */
export type CheckedAction =
  | 'ec2:DescribeRegions'
  | 's3:ListAllMyBuckets'
  | 'lambda:ListFunctions'
  | 'cloudwatch:GetMetricData'
  | 'ce:GetCostAndUsage'
  | 'resource-explorer-2:Search';

/** The calls the Resource Explorer probe makes before its Search (both granted by ViewOnlyAccess). */
export type PrerequisiteAction = 'resource-explorer-2:GetIndex' | 'resource-explorer-2:GetDefaultView';
export const PREREQUISITE_ACTIONS: readonly PrerequisiteAction[] = ['resource-explorer-2:GetIndex', 'resource-explorer-2:GetDefaultView'];

export interface PermissionCheckEntry {
  action: CheckedAction;
  status: PermissionStatus;
  /**
   * Only on a `denied` entry whose refused call was not `action` itself but a call
   * made before it (the Resource Explorer probe's GetIndex or GetDefaultView).
   * Absent otherwise.
   */
  refusedAction?: PrerequisiteAction;
  /** Only on a not_verified ce:GetCostAndUsage entry that AWS didn't answer (knownNotVerifiedCause). Absent otherwise. */
  cause?: NotVerifiedCause;
}

/**
 * Whether a stored or received status is one a reader keeps for `action`: the three
 * permission states for every action, and not_ready for ce:GetCostAndUsage only. A
 * reader drops any other entry (an unknown status, or not_ready on another action).
 */
export function isKnownPermissionStatus(action: unknown, status: unknown): status is PermissionStatus {
  if (status === 'verified' || status === 'denied' || status === 'not_verified') return true;
  return status === 'not_ready' && action === COST_EXPLORER_ACTION;
}

/** A stored or received entry's `cause`, kept only as 'transient' on a not_verified ce:GetCostAndUsage entry. */
export function knownNotVerifiedCause(action: unknown, status: unknown, value: unknown): NotVerifiedCause | undefined {
  return action === COST_EXPLORER_ACTION && status === 'not_verified' && value === 'transient' ? 'transient' : undefined;
}

/**
 * A stored or received entry's `refusedAction`, kept only on a denied Resource Explorer Search
 * entry and only when it is one of that probe's prerequisites.
 */
export function knownRefusedAction(action: unknown, status: unknown, value: unknown): PrerequisiteAction | undefined {
  return action === 'resource-explorer-2:Search' && status === 'denied' && PREREQUISITE_ACTIONS.includes(value as PrerequisiteAction)
    ? (value as PrerequisiteAction)
    : undefined;
}

/** A capability only role contract v2 grants (C4b). */
export type OptionalCapability = 'ec2_rightsizing';
/**
 *   verified                 the call succeeded: the role has the v2 read.
 *   update_required          the role's compare says a known v1 role (PR-2, D2/D3): no call was
 *                            made. Never from an AccessDenied (G-2, D7).
 *   not_available_in_region  the region has no Compute Optimizer endpoint; no call was made.
 *   not_verified             anything else (not v2-ready, unknown, a failed call, a throttling
 *                            hold, no client), and always while the EC2 rightsizing gate is
 *                            off (the catalog rule is planned): then no Compute Optimizer
 *                            client is built and no call is made.
 */
export type OptionalCapabilityStatus = 'verified' | 'update_required' | 'not_available_in_region' | 'not_verified';
export interface OptionalCapabilityEntry {
  capability: OptionalCapability;
  action: 'compute-optimizer:GetEnrollmentStatus';
  status: OptionalCapabilityStatus;
  /** PR-2, gate on only (absent while it is off): the readiness this check found. */
  readiness?: ComputeOptimizerReadiness;
  /** PR-2, gate on only: the enrollment value (permission readiness is `status`, D4). */
  enrollment?: EnrollmentReadiness;
}

/** What the gate-on probe decided, for the caller to store (never served). */
export interface RightsizingProbeOutcome {
  outcome: ReadinessOutcome;
  decision: ComputeOptimizerCallDecision;
  roleKey: string;
}
const probeOutcomes = new WeakMap<OptionalCapabilityEntry, RightsizingProbeOutcome>();

/**
 * The gate-on probe's outcome in `report`, to store as the connection's readiness; null when
 * there is nothing to store (the gate is off, a region with no endpoint, or a hold in force).
 */
export function rightsizingProbeOutcome(report: PermissionCheckReport): RightsizingProbeOutcome | null {
  for (const entry of report.optional) {
    const found = probeOutcomes.get(entry);
    if (found) return found;
  }
  return null;
}

/** PR-2: what the gate-on probe decides from. Ignored while the gate is off. */
export interface RightsizingProbeInput {
  /** The role's fresh compare (never throws: compareRolePolicies). Awaited by this probe only. */
  compare: Promise<PolicyCompareResult>;
  /** Connect (a new connection: no hold) or Check again (bypasses every hold but AWS throttling, D5). */
  caller: 'connect' | 'check_again';
  /** The connection's stored readiness (Check again). */
  stored?: StoredComputeOptimizerReadiness | null;
}

export interface PermissionCheckReport {
  /** One entry per action in PERMISSION_CHECKS, in that order. */
  checks: PermissionCheckEntry[];
  /** Role contract v2 capabilities, apart from `checks` (never a connection warning or failure). */
  optional: OptionalCapabilityEntry[];
}

/** A client that can send one command; what each probe needs. */
type Sender = { send: (command: any, options?: { abortSignal?: AbortSignal }) => Promise<unknown> };

/** ListFunctions is typed so its response can go through projectLambdaFunction. */
type LambdaSender = { send: (command: ListFunctionsCommand, options?: { abortSignal?: AbortSignal }) => Promise<ListFunctionsCommandOutput> };

export interface ProbeClients {
  ec2: Sender;
  s3: Sender;
  lambda: LambdaSender;
  cloudWatch: Sender;
  costExplorer: Sender;
  resourceExplorer: Sender;
}

/** C4b: the clients of the optional v2 capability probes, kept apart from the six checks'. Absent: not_verified, no call. */
export interface OptionalProbeClients {
  computeOptimizer?: Sender;
}

/** A UTC calendar date, YYYY-MM-DD. */
function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

interface Probe {
  action: CheckedAction;
  run: (clients: ProbeClients, signal: AbortSignal, now: number) => Promise<unknown>;
}

/**
 * Thrown by the ec2:DescribeRegions probe so that its outcome takes the same
 * path, and the same narrow "denied" rule (permissionStatusOf), as every other
 * probe's. region-list.ts reports the AWS error's name in `detail`; its own
 * broader "denied" (any 403, AuthFailure) is not used here.
 */
class RegionListOutcomeError extends Error {
  constructor(errorName: string) {
    super('DescribeRegions did not succeed');
    this.name = errorName;
  }
}

/**
 * Thrown by the Resource Explorer probe when the home region is not set up for a
 * Search (region-access PR 1): no usable index, or an index with no default view. Its
 * name is not a permission error, so the action is not_verified, never denied, and no
 * Search is made.
 */
class ResourceExplorerNotSetUpError extends Error {
  constructor(name: 'ResourceExplorerNoIndex' | 'ResourceExplorerNoDefaultView') {
    super('Resource Explorer is not set up for a search in this region');
    this.name = name;
  }
}

/** The prerequisite call each thrown error came from (set by `prerequisite`, read by runPermissionCheck). */
const prerequisiteOf = new WeakMap<object, PrerequisiteAction>();

/** Sends a call made before the probe's own action and remembers, for its error, which call that was. */
async function prerequisite<T>(action: PrerequisiteAction, call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error: unknown) {
    if (error !== null && typeof error === 'object') prerequisiteOf.set(error, action);
    throw error;
  }
}

/**
 * The Resource Explorer Search probe (region-access PR 1), the same gate as the scan's
 * (awsResourceDiscovery.ts inventoryResourceExplorer): GetIndex, then GetDefaultView,
 * then Search WITH the default view's ARN. A Search without a ViewArn is refused (403)
 * by the role's view/* grant in a region with no default view, which read as "denied".
 * A failed GetIndex or GetDefaultView is classified as any probe error is; a refused
 * one is reported with its own action name (`refusedAction`).
 */
async function resourceExplorerSearchProbe(c: ProbeClients, signal: AbortSignal): Promise<void> {
  const index = (await prerequisite('resource-explorer-2:GetIndex', c.resourceExplorer.send(new GetIndexCommand({}), { abortSignal: signal }))) as
    | { State?: unknown }
    | undefined;
  if (!isUsableIndexState(index?.State)) throw new ResourceExplorerNotSetUpError('ResourceExplorerNoIndex');
  const view = (await prerequisite('resource-explorer-2:GetDefaultView', c.resourceExplorer.send(new GetDefaultViewCommand({}), { abortSignal: signal }))) as
    | { ViewArn?: unknown }
    | undefined;
  const viewArn = view?.ViewArn;
  if (typeof viewArn !== 'string' || viewArn.length === 0) throw new ResourceExplorerNotSetUpError('ResourceExplorerNoDefaultView');
  await c.resourceExplorer.send(new SearchCommand({ ViewArn: viewArn, QueryString: '', MaxResults: 1 }), { abortSignal: signal });
}

export const PERMISSION_CHECKS: readonly Probe[] = [
  {
    // Through region-list.ts, the one module allowed to call DescribeRegions.
    // Only an AWS error name the narrow rule accepts counts as denied.
    action: 'ec2:DescribeRegions',
    run: async (c) => {
      const result = await describeAccountRegions(c.ec2, 'us-east-1');
      if (!result.ok) throw new RegionListOutcomeError(result.reason === 'denied' ? result.detail : 'RegionListFailed');
    },
  },
  { action: 's3:ListAllMyBuckets', run: (c, signal) => c.s3.send(new ListBucketsCommand({}), { abortSignal: signal }) },
  {
    // ListFunctions is a sanitised response (function configurations): it is
    // read only through its projection, and the result is discarded.
    action: 'lambda:ListFunctions',
    run: async (c, signal) => {
      const page = await c.lambda.send(new ListFunctionsCommand({ MaxItems: 1 }), { abortSignal: signal });
      (page.Functions ?? []).map(projectLambdaFunction);
    },
  },
  {
    // One metric over the last 10 minutes: whatever it returns, only success matters.
    action: 'cloudwatch:GetMetricData',
    run: (c, signal, now) => c.cloudWatch.send(new GetMetricDataCommand({
      StartTime: new Date(now - 10 * 60 * 1000),
      EndTime: new Date(now),
      MetricDataQueries: [{
        Id: 'devcontrolprobe',
        MetricStat: { Metric: { Namespace: 'AWS/EC2', MetricName: 'CPUUtilization' }, Period: 300, Stat: 'Average' },
        ReturnData: true,
      }],
      MaxDatapoints: 1,
    }), { abortSignal: signal }),
  },
  {
    action: 'ce:GetCostAndUsage',
    run: (c, signal, now) => c.costExplorer.send(new GetCostAndUsageCommand({
      TimePeriod: { Start: utcDate(now - 24 * 60 * 60 * 1000), End: utcDate(now) },
      Granularity: 'DAILY',
      Metrics: ['UnblendedCost'],
    }), { abortSignal: signal }),
  },
  { action: 'resource-explorer-2:Search', run: (c, signal) => resourceExplorerSearchProbe(c, signal) },
];

/** Error names AWS uses for "your permissions do not allow this". Deliberately not every 403. */
const PERMISSION_DENIED_NAMES = new Set(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation']);

export function permissionStatusOf(error: unknown): 'denied' | 'not_verified' {
  const e = (error ?? {}) as { name?: unknown; Code?: unknown; code?: unknown };
  return [e.name, e.Code, e.code].some((n) => typeof n === 'string' && PERMISSION_DENIED_NAMES.has(n)) ? 'denied' : 'not_verified';
}

/** The ce:GetCostAndUsage probe's entry for a failure, from its kind (classifyCostExplorerError, 'connect_check'). */
export function costExplorerProbeOutcome(kind: CostExplorerErrorKind): { status: PermissionStatus; cause?: NotVerifiedCause } {
  if (isCostExplorerNotReady(kind)) return { status: 'not_ready' };
  if (kind === 'denied') return { status: 'denied' };
  return kind === 'transient' ? { status: 'not_verified', cause: 'transient' } : { status: 'not_verified' };
}

/**
 * Real SDK clients on the connect flow's temporary credentials. Cost Explorer is global (us-east-1).
 * The Compute Optimizer client is built only while the EC2 rightsizing gate is on
 * (`rightsizingOn`, defaulting to the shared gate, off while the catalog rule is planned).
 */
export function probeClientsFor(
  credentials: TemporaryRoleCredentials,
  region: string,
  rightsizingOn: boolean = isEc2RightsizingEnabled(),
): ProbeClients & OptionalProbeClients {
  const config = { region, credentials, maxAttempts: 1 };
  return {
    ec2: new EC2Client(config),
    s3: new S3Client(config),
    lambda: new LambdaClient(config),
    cloudWatch: new CloudWatchClient(config),
    costExplorer: new CostExplorerClient({ ...config, region: 'us-east-1' }),
    resourceExplorer: new ResourceExplorer2Client(config),
    ...(rightsizingOn ? { computeOptimizer: new ComputeOptimizerClient(config) } : {}),
  };
}

const RIGHTSIZING_PROBE = { capability: 'ec2_rightsizing', action: 'compute-optimizer:GetEnrollmentStatus' } as const;

function allNotVerified(): PermissionCheckReport {
  return {
    checks: PERMISSION_CHECKS.map(({ action }) => ({ action, status: 'not_verified' as const })),
    optional: [{ ...RIGHTSIZING_PROBE, status: 'not_verified' }],
  };
}

function capabilityEntry(status: OptionalCapabilityStatus, outcome: ReadinessOutcome, store: Omit<RightsizingProbeOutcome, 'outcome'> | null): OptionalCapabilityEntry {
  const entry: OptionalCapabilityEntry = { ...RIGHTSIZING_PROBE, status, readiness: outcome.readiness, enrollment: outcome.enrollment };
  if (store) probeOutcomes.set(entry, { outcome, ...store });
  return entry;
}

/**
 * The EC2 rightsizing capability (C4b, J-8; PR-2): decided from the role's compare
 * (computeOptimizerCallDecision); only a v2-ready role is sent GetEnrollmentStatus, in the
 * home region, and the enrollment value it returns is read (the ruling on J-8).
 */
async function rightsizingCapability(
  client: Sender | undefined,
  region: string,
  timeoutMs: number,
  context: string,
  input: RightsizingProbeInput | undefined,
  now: number
): Promise<OptionalCapabilityEntry> {
  if (!computeOptimizerAvailableIn(region)) {
    return capabilityEntry('not_available_in_region', { call: 'none', enrollment: 'not_checked', readiness: 'not_available_in_region', failure: null }, null);
  }
  const compare = input ? await input.compare : null;
  const decision = computeOptimizerCallDecision(compare);
  const roleKey = computeOptimizerRoleKey(compare);
  if (decision !== 'call') {
    return capabilityEntry(decision === 'update_required' ? 'update_required' : 'not_verified', outcomeWithoutCall(decision), { decision, roleKey });
  }
  if (input?.caller === 'check_again') {
    const hold = holdInForce(input.stored ?? null, new Date(now), roleKey, 'check_again');
    if (hold) return capabilityEntry('not_verified', { call: 'none', enrollment: 'not_checked', readiness: 'couldnt_check', failure: 'rate_limited' }, null);
  }
  if (!client) return capabilityEntry('not_verified', { call: 'none', enrollment: 'not_checked', readiness: 'couldnt_check', failure: 'error' }, { decision, roleKey });
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const response = await Promise.race([
      client.send(new GetEnrollmentStatusCommand({}), { abortSignal: controller.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Object.assign(new Error(`permission check exceeded ${timeoutMs} ms`), { name: 'TimeoutError' }));
        }, timeoutMs);
      }),
    ]);
    return capabilityEntry('verified', outcomeOfEnrollment(enrollmentValueOf(response, new Date(now))), { decision, roleKey });
  } catch (error: unknown) {
    const outcome = outcomeOfRead(classifyComputeOptimizerError(error));
    const name = (error as { name?: unknown } | null)?.name;
    console.warn(`[Connect AWS] Optional capability ${RIGHTSIZING_PROBE.action}: ${outcome.readiness} (${typeof name === 'string' ? name.slice(0, 64) : 'unknown error'}) for ${context}`);
    return capabilityEntry('not_verified', outcome, { decision, roleKey });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs every probe at once, each cancelled after `timeoutMs`. Never throws.
 * Without credentials no call is made and every action is not_verified.
 * While `rightsizingEnabled` answers false, no Compute Optimizer client is built, none
 * passed in `clients` is used, and the capability is not_verified.
 * C4b-on ON-1: Connect and Check again (aws.routes.ts) pass, as `rightsizingEnabled`, their
 * isComputeOptimizerEligible answer (the EC2 rightsizing gate AND the plan, failing closed),
 * so nothing is asked of Compute Optimizer while the gate is off, or for an organization
 * whose plan excludes EC2 rightsizing. There is no default: `rightsizingEnabled` is required,
 * and the compiler enforces it (a call that leaves it out does not type-check).
 */
export async function runPermissionCheck(params: {
  credentials: TemporaryRoleCredentials | null;
  region: string;
  context: string;
  timeoutMs?: number;
  clients?: ProbeClients & OptionalProbeClients;
  now?: () => number;
  /** Required, no default (ON-1 review L-2): the caller's isComputeOptimizerEligible answer. */
  rightsizingEnabled: () => boolean;
  /** PR-2: the compare the rightsizing probe decides from (gate on only). Absent: unknown, no call. */
  rightsizing?: RightsizingProbeInput;
}): Promise<PermissionCheckReport> {
  if (!params.credentials && !params.clients) return allNotVerified();
  const rightsizingOn = params.rightsizingEnabled();
  let clients: ProbeClients & OptionalProbeClients;
  try {
    clients = params.clients ?? probeClientsFor(params.credentials!, params.region, rightsizingOn);
  } catch {
    return allNotVerified();
  }
  const timeoutMs = params.timeoutMs ?? 5_000;
  const now = (params.now ?? Date.now)();

  const optionalPromise: Promise<OptionalCapabilityEntry> = rightsizingOn
    ? rightsizingCapability(clients.computeOptimizer, params.region, timeoutMs, params.context, params.rightsizing, now)
    : Promise.resolve({ ...RIGHTSIZING_PROBE, status: 'not_verified' });
  const checks = await Promise.all(PERMISSION_CHECKS.map(async ({ action, run }): Promise<PermissionCheckEntry> => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        run(clients, controller.signal, now),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            const timeout = new Error(`permission check exceeded ${timeoutMs} ms`);
            timeout.name = 'TimeoutError';
            reject(timeout);
          }, timeoutMs);
        }),
      ]);
      return { action, status: 'verified' };
    } catch (error: unknown) {
      // Cost Explorer: the shared classifier, which reads the AWS message in memory only. Its kind is
      // logged beside the name; the message never is (F1). Every other probe: the narrow rule, as before.
      const kind = action === COST_EXPLORER_ACTION ? classifyCostExplorerError(error, 'connect_check') : null;
      const { status, cause } = kind ? costExplorerProbeOutcome(kind) : { status: permissionStatusOf(error), cause: undefined };
      const name = (error as { name?: unknown } | null)?.name;
      const failedAt = error !== null && typeof error === 'object' ? prerequisiteOf.get(error) : undefined;
      console.warn(
        `[Connect AWS] Permission check ${action}: ${status} (${typeof name === 'string' ? name.slice(0, 64) : 'unknown error'}`
        + `${kind ? `, ${kind}` : ''}${failedAt ? ` at ${failedAt}` : ''}) for ${params.context}`
      );
      const refusedAction = knownRefusedAction(action, status, failedAt);
      if (refusedAction) return { action, status, refusedAction };
      return cause ? { action, status, cause } : { action, status };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
  return { checks, optional: [await optionalPromise] };
}
