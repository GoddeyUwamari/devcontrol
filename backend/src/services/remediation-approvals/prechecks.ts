/**
 * Every safety check before a stop, as pure judgements over facts already read.
 * The same list runs twice (Q6b): before the snapshot, and again after it
 * completes, immediately before the stop. Nothing is carried from the first run
 * to the second. The preview runs the first pass and uses nothing up.
 *
 * Fail closed: a fact that could not be read refuses. Each refusal is a code
 * and one fixed sentence; no AWS text.
 */
import { MANAGED_TAG_PREFIXES, PROTECT_TAG_KEY } from '../../config/remediation-approvals';
import type { InstanceFacts, InstanceRead } from './instance-read';
import type { RiskLevel } from './risk';
import { riskIncreased } from './risk';

export type PrecheckPhase = 'before_snapshot' | 'before_stop';
/** What a refusal can say about AWS: also that a snapshot may exist, when its reply was lost. */
export type RefusalEnding = PrecheckPhase | 'snapshot_unknown';

export const SENTENCES = {
  approvals_disabled: 'Remediation approvals are turned off.',
  execution_disabled: 'Applying is turned off.',
  plan_not_eligible: 'Applying needs the Enterprise plan.',
  not_allowlisted: "Applying isn't turned on for this workspace.",
  paused: 'Applying is paused for this workspace. After it is resumed, a new approval is needed.',
  workspace_closed: 'This workspace is closed.',
  approval_not_usable: 'This approval was already used, or it was revoked or cancelled. Approve again to apply.',
  approval_expired: 'This approval expired (approvals last 24 hours). Approve again to apply.',
  approver_not_allowed: 'The person who approved this is no longer an owner or admin of this workspace.',
  connection_changed: 'Your AWS connection changed since this was approved.',
  role_not_ready: "DevControl's remediation role isn't set up or needs attention.",
  platform_unavailable: "DevControl couldn't use its own AWS identity. This isn't a problem with your AWS account or role.",
  evidence_too_old: "DevControl's checks took too long to rely on.",
  not_allowed: "This action isn't allowed on this resource.",
  finding_not_eligible: "DevControl's current checks no longer confirm this instance as low-activity.",
  finding_changed: 'The finding changed since this was approved.',
  region_not_supported: "This instance isn't in the region DevControl checks for this connection.",
  instance_not_found: 'AWS no longer reports this instance.',
  instance_unreadable: "DevControl couldn't read this instance and its tags.",
  protected: 'This resource is tagged devcontrol:protect.',
  already_stopped: 'This instance is already stopped.',
  not_running: "This instance isn't running.",
  instance_changed: 'This instance changed since it was approved (restarted, resized or its root disk replaced).',
  managed_instance: 'This instance is managed by Auto Scaling, EKS or another service that would replace it. Stop it from that service instead.',
  behind_load_balancer: 'This instance is registered with a load balancer.',
  topology_unreadable: "DevControl couldn't check whether this instance is behind a load balancer or in an Auto Scaling group.",
  not_stoppable: "AWS can't stop this kind of instance (instance-store root or Spot).",
  instance_store: "Stopping erases an instance's local instance-store disks, so DevControl won't do it.",
  instance_store_unreadable: "DevControl couldn't check whether this instance has instance-store disks.",
  no_root_volume: "There's no root disk to snapshot first.",
  root_volume_unreadable: "DevControl couldn't read this instance's root disk.",
  became_active: 'This instance has been busier since DevControl checked it.',
  activity_unreadable: "DevControl couldn't check this instance's recent activity.",
  risk_changed: "This instance's risk is higher than when it was approved. Approve it again.",
} as const;
export type RefusalCode = keyof typeof SENTENCES;

const ENDING: Record<RefusalEnding, string> = {
  before_snapshot: 'No change was made in AWS.',
  before_stop: 'A snapshot of the root disk was made and is kept (billed until you delete it). The instance was not stopped.',
  snapshot_unknown: "The instance was not stopped. DevControl couldn't confirm whether a snapshot was made. Look in AWS for snapshots tagged devcontrol:approval-id.",
};

/** The fixed sentence for a refusal, ending with what did and did not happen in AWS. */
export function refusalSentence(code: RefusalCode, phase: RefusalEnding = 'before_snapshot'): string {
  return `${SENTENCES[code]} ${ENDING[phase]}`;
}

/** What must be true of the instance itself, at approval and at every pre-check. */
export function judgeInstance(read: InstanceRead): RefusalCode[] {
  if (read.kind === 'not_found') return ['instance_not_found'];
  if (read.kind === 'unreadable') return ['instance_unreadable'];
  const f = read.facts;
  const out: RefusalCode[] = [];
  const keys = f.tags.map((t) => t.key.trim().toLowerCase());
  if (keys.includes(PROTECT_TAG_KEY)) out.push('protected');
  if (f.tags.some((t) => t.key === 'App' && t.value === 'DevControl')) out.push('not_allowed');
  if (f.state === 'stopped' || f.state === 'stopping') out.push('already_stopped');
  else if (f.state !== 'running') out.push('not_running');
  if (f.topology === 'auto_scaling' || keys.some((k) => MANAGED_TAG_PREFIXES.some((p) => k.startsWith(p)))) out.push('managed_instance');
  if (f.topology === 'load_balancer') out.push('behind_load_balancer');
  if (f.topology === 'unreadable') out.push('topology_unreadable');
  if (f.rootDeviceType !== 'ebs' || f.lifecycle !== 'on_demand') out.push('not_stoppable');
  if (f.instanceStore === 'unreadable') out.push('instance_store_unreadable');
  else if (f.instanceStore) out.push('instance_store');
  if (f.rootVolume === null) out.push('no_root_volume');
  if (f.rootVolume === 'unreadable') out.push('root_volume_unreadable');
  if (f.activity === 'active') out.push('became_active');
  if (f.activity === 'unreadable') out.push('activity_unreadable');
  return out;
}

/** The identity an approval was given for: a restart, resize or new root disk makes it another instance to stop. */
export interface ApprovedInstance { instanceType: string | null; launchTime: string | null; rootVolumeId: string | null }

export function sameInstance(approved: ApprovedInstance, now: InstanceFacts): boolean {
  const rootVolumeId = now.rootVolume !== null && now.rootVolume !== 'unreadable' ? now.rootVolume.id : null;
  return approved.launchTime !== null && approved.rootVolumeId !== null
    && approved.instanceType === now.instanceType && approved.launchTime === now.launchTime && approved.rootVolumeId === rootVolumeId;
}

/** Everything that needs no AWS call. A null fact means it could not be read, and refuses. */
export interface WorkspaceFacts {
  approvalsEnabled: boolean;
  /** ENABLE_AUTOMATED_REMEDIATION (Q22). */
  executionEnabled: boolean;
  /** The plan in force now is Enterprise (Q17). */
  planEligible: boolean;
  /** The workspace is on the allowlist (D-6). */
  allowlisted: boolean;
  /** Judged for the run that has already used this approval, not for a preview or a claim. */
  inRun?: boolean;
  workspaceOpen: boolean;
  paused: boolean | null;
  approvalStatus: string;
  approvalExpired: boolean;
  epochMatches: boolean;
  approverRole: string | null;
  connectionMatches: boolean;
  roleReady: boolean;
  selfProtection: 'clear' | 'protected' | 'unverified';
  findingEligible: boolean;
  findingUnchanged: boolean;
  regionSupported: boolean;
}

export function judgeWorkspace(f: WorkspaceFacts, phase: PrecheckPhase): RefusalCode[] {
  const out: RefusalCode[] = [];
  if (!f.approvalsEnabled) out.push('approvals_disabled');
  if (!f.executionEnabled) out.push('execution_disabled');
  if (!f.workspaceOpen) out.push('workspace_closed');
  // A closed workspace has no plan in force: that is not a plan that is too small.
  else if (!f.planEligible) out.push('plan_not_eligible');
  if (!f.allowlisted) out.push('not_allowlisted');
  if (f.paused !== false) out.push('paused');
  // Paused since this approval, and resumed: applying is not paused now, but the approval stays unusable (N-7).
  const pausedSince = f.paused === false && !f.epochMatches;
  // Applying uses the approval up, so inside its run it reads 'executing'.
  const used = f.inRun === true || phase === 'before_stop';
  if (f.approvalStatus !== (used ? 'executing' : 'approved') || pausedSince) out.push('approval_not_usable');
  // Expiry limits when an approval may be used, not how long AWS may take to finish the snapshot.
  else if (!used && f.approvalExpired) out.push('approval_expired');
  if (f.approverRole !== 'owner' && f.approverRole !== 'admin') out.push('approver_not_allowed');
  if (!f.connectionMatches) out.push('connection_changed');
  if (!f.roleReady) out.push('role_not_ready');
  if (f.selfProtection !== 'clear') out.push('not_allowed');
  if (!f.findingEligible) out.push('finding_not_eligible');
  else if (!f.findingUnchanged) out.push('finding_changed');
  if (!f.regionSupported) out.push('region_not_supported');
  return out;
}

export function judgeAgainstApproval(approved: ApprovedInstance & { riskLevel: RiskLevel }, now: InstanceFacts, riskNow: RiskLevel): RefusalCode[] {
  const out: RefusalCode[] = [];
  if (!sameInstance(approved, now)) out.push('instance_changed');
  if (riskIncreased(approved.riskLevel, riskNow)) out.push('risk_changed');
  return out;
}
