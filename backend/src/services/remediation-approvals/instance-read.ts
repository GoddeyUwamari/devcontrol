/**
 * What AWS says about one instance now: the facts an approval stores and a
 * pre-check judges. Reads only, with the workspace's read connection. A failed
 * read is 'unreadable', never "no" or "none"; AWS's text is never kept.
 *
 * Tags: DescribeInstances returns them inline, and leaves the field out for an
 * instance with no tags, so tags are unreadable only when the read itself
 * failed (the inventory's rule, INLINE_TAG_TYPES).
 */
import { DescribeInstancesCommand, DescribeInstanceTypesCommand, DescribeVolumesCommand, type Instance } from '@aws-sdk/client-ec2';
import { LOW_ACTIVITY_RULE } from '../../config/low-activity-rule';
import { awsErrorForLog } from '../../utils/aws-error-log';
import type { AWSClients } from '../aws-client-factory.service';
import { fetchMetricDataBatchWithStatus, type BatchMetricQuery } from '../cloudwatch-metric-batch.util';
import { instanceIpAddresses } from '../cost-optimization.service';
import { judgeLowActivityTopology } from '../low-activity-evaluation';
import { readLowActivityTopology } from '../low-activity-topology';

export type ReadClients = Pick<AWSClients, 'ec2' | 'cloudWatch' | 'elb' | 'elbClassic' | 'autoScaling'>;

const HOUR_MS = 3_600_000;

export interface InstanceFacts {
  state: string | null;
  instanceType: string | null;
  launchTime: string | null;
  platformDetails: string | null;
  tenancy: string | null;
  lifecycle: 'on_demand' | 'spot' | 'other';
  rootDeviceType: string | null;
  rootVolume: { id: string; sizeGb: number | null; type: string | null; encrypted: boolean | null } | null | 'unreadable';
  instanceStore: boolean | 'unreadable';
  autoAssignedPublicIp: boolean;
  elasticIp: boolean;
  tags: Array<{ key: string; value: string }>;
  topology: 'clear' | 'load_balancer' | 'auto_scaling' | 'unreadable';
  activity: 'idle' | 'active' | 'unreadable';
}

export type InstanceRead = { kind: 'found'; facts: InstanceFacts } | { kind: 'not_found' } | { kind: 'unreadable' };

function logFailure(what: string, error: unknown): void {
  console.error(`[Remediation] ${what} read failed: ${awsErrorForLog(error)}`);
}

/** The first non-blank value of a tag, whatever the case of its key. */
export function tagValue(tags: InstanceFacts['tags'], key: string): string | null {
  return tags.find((t) => t.key.trim().toLowerCase() === key && t.value.trim() !== '')?.value.trim() ?? null;
}

async function readRootVolume(ec2: ReadClients['ec2'], instance: Instance): Promise<InstanceFacts['rootVolume']> {
  const id = instance.BlockDeviceMappings?.find((m) => m.DeviceName === instance.RootDeviceName)?.Ebs?.VolumeId;
  if (!id) return null;
  try {
    const volume = (await ec2.send(new DescribeVolumesCommand({ VolumeIds: [id] }))).Volumes?.[0];
    if (!volume) return 'unreadable';
    return { id, sizeGb: volume.Size ?? null, type: volume.VolumeType ?? null, encrypted: volume.Encrypted ?? null };
  } catch (error) {
    logFailure('root volume', error);
    return 'unreadable';
  }
}

async function readInstanceStore(ec2: ReadClients['ec2'], instance: Instance): Promise<InstanceFacts['instanceStore']> {
  if (!instance.InstanceType) return 'unreadable';
  try {
    const type = (await ec2.send(new DescribeInstanceTypesCommand({ InstanceTypes: [instance.InstanceType] }))).InstanceTypes?.[0];
    return typeof type?.InstanceStorageSupported === 'boolean' ? type.InstanceStorageSupported : 'unreadable';
  } catch (error) {
    logFailure('instance type', error);
    return 'unreadable';
  }
}

/**
 * Activity since the finding's window ended, by the finding's own thresholds.
 * One datapoint at or above a threshold is activity, even when another read
 * failed; otherwise all three series must have answered.
 */
export async function readActivitySince(client: ReadClients['cloudWatch'], instanceId: string, windowEnd: Date, now: Date): Promise<InstanceFacts['activity']> {
  const end = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  if (Number.isNaN(windowEnd.getTime())) return 'unreadable';
  if (end.getTime() - windowEnd.getTime() < HOUR_MS) return 'idle';
  const { cpu, network } = LOW_ACTIVITY_RULE;
  const query = (id: string, namespace: string, metricName: string, stat: BatchMetricQuery['stat']): BatchMetricQuery =>
    ({ id, namespace, metricName, stat, period: HOUR_MS / 1000, dimensions: [{ Name: 'InstanceId', Value: instanceId }] });
  try {
    const { results, statuses } = await fetchMetricDataBatchWithStatus(client, [
      query('cpu', cpu.namespace, cpu.metric, cpu.stat),
      query('net_in', network.namespace, network.metrics[0], network.stat),
      query('net_out', network.namespace, network.metrics[1], network.stat),
    ], windowEnd, end);
    if ((results.get('cpu')?.values ?? []).some((v) => v >= cpu.daily_peak_below_percent)) return 'active';
    const bytesByDay = new Map<string, number>();
    for (const id of ['net_in', 'net_out']) {
      const series = results.get(id);
      series?.values.forEach((value, i) => {
        const day = series.timestamps[i]?.toISOString().slice(0, 10) ?? '';
        bytesByDay.set(day, (bytesByDay.get(day) ?? 0) + value);
      });
    }
    if ([...bytesByDay.values()].some((bytes) => bytes >= network.daily_total_below_bytes)) return 'active';
    return ['cpu', 'net_in', 'net_out'].every((id) => statuses.get(id)?.outcome === 'complete') ? 'idle' : 'unreadable';
  } catch (error) {
    logFailure('activity', error);
    return 'unreadable';
  }
}

async function readTopology(clients: ReadClients, instance: Instance & { InstanceId: string }): Promise<InstanceFacts['topology']> {
  const verdict = judgeLowActivityTopology({
    instanceId: instance.InstanceId,
    ipAddresses: instanceIpAddresses(instance),
    autoScalingTag: (instance.Tags ?? []).some((t) => t.Key === 'aws:autoscaling:groupName'),
  }, await readLowActivityTopology(clients, [instance.InstanceId]));
  if (verdict.kind === 'clear') return 'clear';
  return verdict.kind === 'not_low_activity' ? verdict.reason : 'unreadable';
}

export async function readInstance(clients: ReadClients, instanceId: string, windowEnd: Date, now: Date): Promise<InstanceRead> {
  let instance: Instance | undefined;
  try {
    const answer = await clients.ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
    instance = answer.Reservations?.flatMap((r) => r.Instances ?? []).find((i) => i.InstanceId === instanceId);
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'InvalidInstanceID.NotFound') return { kind: 'not_found' };
    logFailure('instance', error);
    return { kind: 'unreadable' };
  }
  if (!instance) return { kind: 'not_found' };
  const [rootVolume, instanceStore, topology, activity] = await Promise.all([
    readRootVolume(clients.ec2, instance),
    readInstanceStore(clients.ec2, instance),
    readTopology(clients, instance as Instance & { InstanceId: string }),
    readActivitySince(clients.cloudWatch, instanceId, windowEnd, now),
  ]);
  // AWS marks an Elastic IP with the account that owns it; an auto-assigned address belongs to 'amazon'.
  const associations = (instance.NetworkInterfaces ?? []).map((n) => n.Association).filter((a) => a?.PublicIp);
  return {
    kind: 'found',
    facts: {
      state: instance.State?.Name ?? null,
      instanceType: instance.InstanceType ?? null,
      launchTime: instance.LaunchTime?.toISOString() ?? null,
      platformDetails: instance.PlatformDetails ?? null,
      tenancy: instance.Placement?.Tenancy ?? null,
      lifecycle: instance.InstanceLifecycle === undefined ? 'on_demand' : instance.InstanceLifecycle === 'spot' ? 'spot' : 'other',
      rootDeviceType: instance.RootDeviceType ?? null,
      rootVolume, instanceStore, topology, activity,
      autoAssignedPublicIp: associations.some((a) => a?.IpOwnerId === 'amazon') || (associations.length === 0 && !!instance.PublicIpAddress),
      elasticIp: associations.some((a) => a?.IpOwnerId !== 'amazon'),
      tags: (instance.Tags ?? []).map((t) => ({ key: t.Key ?? '', value: t.Value ?? '' })),
    },
  };
}
