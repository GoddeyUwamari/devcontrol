/** Shared by the remediation approvals suites: a workspace with an AWS account and an eligible finding, and fake read clients. Placeholders only. */
import { Pool } from 'pg';
import { LOW_ACTIVITY_RULE } from '../../../config/low-activity-rule';
import { ISSUE_EC2_IDLE_INSTANCE } from '../../../config/optimization-rules';
import { installTenantTagReset } from '../../../config/database';
import { ensureSharedFixtureTable } from '../../../routes/__tests__/shared-fixture-tables';
import type { RemediationApprovalDeps } from '../service';

export function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

export const adminPool = () => new Pool({ ...dbConfig(), max: 4 });
/** The real application role: row level security and grants apply as in production. */
export const devcontrolPool = () => installTenantTagReset(new Pool({ ...dbConfig(), max: 8, options: '-c role=devcontrol' }));

const suffix = () => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');

/** What production grants devcontrol outside the migrations that CI bootstraps. */
export async function prepare(admin: Pool): Promise<void> {
  await ensureSharedFixtureTable(admin, 'aws_accounts');
  for (let attempt = 1; ; attempt += 1) {
    try {
      await admin.query('GRANT SELECT ON organizations, users, organization_memberships, cost_recommendations, aws_accounts TO devcontrol');
      // Production: devcontrol owns organizations. SELECT ... FOR KEY SHARE needs UPDATE on a column.
      await admin.query('GRANT UPDATE (updated_at) ON organizations TO devcontrol');
      return;
    } catch (error) {
      // Two suites granting on one table at once: "tuple concurrently updated".
      if (attempt >= 5 || (error as { code?: string }).code !== 'XX000') throw error;
    }
  }
}

export interface Workspace {
  id: string;
  owner: string;
  admin: string;
  member: string;
  viewer: string;
  accountRowId: string;
  accountId: string;
  instanceId: string;
  findingId: string;
}

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;

export class Fixtures {
  private readonly orgIds: string[] = [];
  private readonly userIds: string[] = [];
  constructor(private readonly admin: Pool) {}

  async org(tier = 'enterprise'): Promise<string> {
    const { rows } = await this.admin.query(
      `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, $2, 'active') RETURNING id::text AS id`,
      [`rem-${suffix()}`, tier]);
    this.orgIds.push(rows[0].id);
    return rows[0].id;
  }

  async user(organizationId: string, role: string): Promise<string> {
    const { rows } = await this.admin.query(
      `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', $2) RETURNING id::text AS id`, [`rem-${role}-${suffix()}@example.com`, `Rem ${role}`]);
    this.userIds.push(rows[0].id);
    await this.admin.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, $3, now(), true)`, [organizationId, rows[0].id, role]);
    return rows[0].id;
  }

  async finding(organizationId: string, instanceId: string, metadata: Record<string, unknown> = {}, region = 'us-east-1'): Promise<string> {
    const evaluatedAt = new Date(Date.now() - 3_600_000).toISOString();
    const { rows } = await this.admin.query(
      `INSERT INTO cost_recommendations (organization_id, resource_id, resource_type, issue, severity, status, aws_region, potential_savings, metadata)
       VALUES ($1, $2, 'EC2', $3, 'MEDIUM', 'ACTIVE', $4, 50, $5) RETURNING id::text AS id`,
      [organizationId, instanceId, ISSUE_EC2_IDLE_INSTANCE, region, JSON.stringify({
        rule_version: LOW_ACTIVITY_RULE.version, rule: { id: LOW_ACTIVITY_RULE.id, version: LOW_ACTIVITY_RULE.version }, low_activity: { evaluated_at: evaluatedAt, window_start: '2026-12-01T00:00:00.000Z', window_end: evaluatedAt, worst: { cpu_peak_percent: 2 } }, ...metadata,
      })]);
    return rows[0].id;
  }

  /** `ready`: on the allowlist, with a remediation role last checked as ready, so an approval can be applied. */
  async workspace(tier = 'enterprise', { ready = true }: { ready?: boolean } = {}): Promise<Workspace> {
    const id = await this.org(tier);
    const [owner, admin, member, viewer] = await Promise.all(ROLES.map((r) => this.user(id, r)));
    const accountId = String(Math.floor(1e11 + Math.random() * 8.99e11));
    const { rows } = await this.admin.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, nickname, external_id, region, connected_at, status)
       VALUES ($1, $2, $3, 'Sandbox', 'placeholder-external-id', 'us-east-1', now(), 'active') RETURNING id::text AS id`,
      [id, `arn:aws:iam::${accountId}:role/DevControlRole`, accountId]);
    const instanceId = `i-${hex(17)}`;
    if (ready) {
      await this.allowlist(id, true);
      await this.admin.query(
        `INSERT INTO remediation_access_roles (organization_id, aws_connection_id, aws_account_id, role_name, template_version, status, last_checked_at, last_ready_at)
         VALUES ($1, $2, $3, 'DevControlRemediation', 1, 'ready', now(), now())`, [id, rows[0].id, accountId]);
      await this.admin.query(`INSERT INTO aws_org_remediation_external_ids (organization_id, external_id) VALUES ($1, $2)`, [id, id.replace(/-/g, '')]);
    }
    return { id, owner, admin, member, viewer, accountRowId: rows[0].id, accountId, instanceId, findingId: await this.finding(id, instanceId) };
  }

  async allowlist(organizationId: string, enabled: boolean): Promise<void> {
    await this.admin.query(
      `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by) VALUES ($1, 'remediation_execution', $2, 'test')
       ON CONFLICT (organization_id, flag) DO UPDATE SET enabled = EXCLUDED.enabled`, [organizationId, enabled]);
  }

  /** What a worker has done by the time it claims `step`: a lease, passed checks and, for a stop, a completed snapshot. Returns the lease. */
  async readyFor(step: string, executionId: string): Promise<string> {
    const passed = `jsonb_build_object('passed', true, 'evidence_from', clock_timestamp()::text)`;
    const { rows } = await this.admin.query(
      `UPDATE remediation_executions SET lease_token = COALESCE(lease_token, gen_random_uuid()), lease_expires_at = now() + interval '5 minutes', precheck = ${passed}
        WHERE id = $1 AND state = 'running' RETURNING lease_token::text AS lease`, [executionId]);
    if (step === 'stop_instances' && rows[0]) {
      await this.admin.query(`INSERT INTO remediation_step_claims (organization_id, execution_id, step) SELECT organization_id, id, 'create_snapshot' FROM remediation_executions WHERE id = $1 ON CONFLICT DO NOTHING`, [executionId]);
      await this.admin.query(`UPDATE remediation_step_claims SET state = 'succeeded', outcome_code = 'accepted', outcome_at = now() WHERE execution_id = $1 AND step = 'create_snapshot' AND state = 'claimed'`, [executionId]);
      await this.admin.query(`INSERT INTO remediation_snapshots (organization_id, execution_id, region, snapshot_id, volume_id, state, state_checked_at)
                              SELECT organization_id, id, 'us-east-1', 'snap-0123456789abcdef0', 'vol-0123456789abcdef0', 'completed', now() FROM remediation_executions WHERE id = $1
                              ON CONFLICT ON CONSTRAINT remediation_snapshots_one DO UPDATE SET state = 'completed', state_checked_at = now()`, [executionId]);
      await this.admin.query(`UPDATE remediation_executions SET repeat_precheck = ${passed} WHERE id = $1`, [executionId]);
    }
    return rows[0]?.lease ?? '00000000-0000-4000-8000-000000000000';
  }

  /** Moves an approval, and all its times together, into the past. Triggers are off for this one superuser transaction only. */
  async ageApproval(approvalId: string, interval: string): Promise<void> {
    await this.withoutTriggers(`UPDATE remediation_approvals SET approved_at = approved_at - $2::interval, expires_at = expires_at - $2::interval WHERE id = $1`, [approvalId, interval]);
  }

  async withoutTriggers(sql: string, values: unknown[]): Promise<void> {
    const client = await this.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(sql, values);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async cleanup(): Promise<void> {
    await this.admin.query('DELETE FROM audit_logs WHERE organization_id = ANY($1)', [this.orgIds]).catch(() => undefined);
    await this.admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1::uuid[])', [this.orgIds]);
    await this.admin.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [this.orgIds]);
    await this.admin.query('DELETE FROM organizations WHERE id = ANY($1)', [this.orgIds]);
    await this.admin.query('DELETE FROM users WHERE id = ANY($1)', [this.userIds]);
  }
}

/** What fake AWS answers. `fail` names commands that throw. */
export interface FakeAws {
  instance?: Record<string, unknown> | null;
  volumes?: Array<Record<string, unknown>>;
  instanceStorage?: boolean;
  metrics?: Record<string, { values: number[]; status?: string }>;
  targets?: string[];
  asgMembers?: string[];
  /** DescribeSnapshots: what a search by tag, or by ID, finds. */
  snapshots?: Array<{ SnapshotId: string; State: string }>;
  /** The remediation role as IAM returns it, by command name; a missing one fails. */
  role?: Record<string, unknown>;
  fail?: Record<string, string>;
  accountId?: string;
  region?: string;
}

export const LAUNCHED = new Date('2026-10-01T00:00:00Z');

export function instanceOf(instanceId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    InstanceId: instanceId, InstanceType: 't3.medium', State: { Name: 'running' }, LaunchTime: LAUNCHED, PlatformDetails: 'Linux/UNIX',
    Placement: { Tenancy: 'default' }, RootDeviceType: 'ebs', RootDeviceName: '/dev/xvda', PrivateIpAddress: '10.0.0.5',
    BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-0123456789abcdef0' } }], NetworkInterfaces: [],
    Tags: [{ Key: 'Environment', Value: 'dev' }, { Key: 'Owner', Value: 'platform' }], ...overrides,
  };
}

export function fakeClients(ws: Pick<Workspace, 'accountId' | 'instanceId'>, aws: FakeAws = {}, calls: string[] = []) {
  const send = async (command: { constructor: { name: string }; input: any }): Promise<any> => {
    const name = command.constructor.name;
    calls.push(name);
    if (aws.fail?.[name]) throw Object.assign(new Error('AWS text that must never be shown'), { name: aws.fail[name] });
    switch (name) {
      case 'DescribeInstancesCommand':
        return { Reservations: aws.instance === null ? [] : [{ Instances: [aws.instance ?? instanceOf(ws.instanceId)] }] };
      case 'DescribeSnapshotsCommand':
        return { Snapshots: (aws.snapshots ?? []).filter((s) => !command.input.SnapshotIds || command.input.SnapshotIds.includes(s.SnapshotId)) };
      case 'GetRoleCommand': case 'ListAttachedRolePoliciesCommand': case 'ListRolePoliciesCommand': case 'GetRolePolicyCommand':
        if (!aws.role) throw Object.assign(new Error('no such role'), { name: 'NoSuchEntityException' });
        return aws.role[name];
      case 'DescribeVolumesCommand':
        return { Volumes: aws.volumes ?? [{ VolumeId: command.input.VolumeIds[0], Size: 30, VolumeType: 'gp3', Encrypted: true }] };
      case 'DescribeInstanceTypesCommand':
        return { InstanceTypes: [{ InstanceStorageSupported: aws.instanceStorage ?? false }] };
      case 'DescribeTargetGroupsCommand':
        return { TargetGroups: aws.targets ? [{ TargetGroupArn: 'tg-placeholder', TargetType: 'instance' }] : [] };
      case 'DescribeTargetHealthCommand':
        return { TargetHealthDescriptions: (aws.targets ?? []).map((Id) => ({ Target: { Id } })) };
      case 'DescribeLoadBalancersCommand':
        return { LoadBalancerDescriptions: [] };
      case 'DescribeAutoScalingInstancesCommand':
        return { AutoScalingInstances: (aws.asgMembers ?? []).map((InstanceId) => ({ InstanceId })) };
      case 'GetMetricDataCommand':
        return {
          MetricDataResults: command.input.MetricDataQueries.map((q: { Id: string }) => {
            const series = aws.metrics?.[q.Id] ?? { values: [1] };
            return { Id: q.Id, StatusCode: series.status ?? 'Complete', Values: series.values, Timestamps: series.values.map((_, i) => new Date(Date.parse('2026-12-20T00:00:00Z') + i * 3_600_000)) };
          }),
        };
      default:
        throw new Error(`unexpected AWS call in a test: ${name}`);
    }
  };
  const client = { send };
  return {
    accountId: aws.accountId ?? ws.accountId, region: aws.region ?? 'us-east-1',
    ec2: client, cloudWatch: client, elb: client, elbClassic: client, autoScaling: client, iam: client,
  } as unknown as Awaited<ReturnType<RemediationApprovalDeps['clients']>>;
}

/** Both identifiers of DevControl's own infrastructure, so self-protection can answer. */
export function setSelfProtection(): () => void {
  const before = [process.env.DEVCONTROL_PROD_INSTANCE_ID, process.env.DEVCONTROL_OPERATIONAL_ORG_ID];
  process.env.DEVCONTROL_PROD_INSTANCE_ID = 'i-00000000000000000';
  process.env.DEVCONTROL_OPERATIONAL_ORG_ID = '00000000-0000-4000-8000-000000000000';
  return () => {
    for (const [i, name] of ['DEVCONTROL_PROD_INSTANCE_ID', 'DEVCONTROL_OPERATIONAL_ORG_ID'].entries()) {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    }
  };
}
