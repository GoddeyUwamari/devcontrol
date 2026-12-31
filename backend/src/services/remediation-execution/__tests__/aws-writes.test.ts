/** The two writes: what is sent, sent once, and how each answer is read. */
import { CreateSnapshotCommand, StopInstancesCommand } from '@aws-sdk/client-ec2';
import { classifyWriteError, createSnapshot, stopInstance, writeClient } from '../aws-writes';

const target = { region: 'us-east-1', approvalId: 'approval-1', instanceId: 'i-1' };
const answering = (answer: unknown) => ({ send: jest.fn(async () => { if (answer instanceof Error) throw answer; return answer; }) });
const awsError = (name: string, httpStatusCode?: number) => Object.assign(new Error('AWS text'), { name, $metadata: { httpStatusCode, requestId: 'req-1' } });
beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

it('the client makes one attempt', async () => {
  const client = writeClient({ accessKeyId: 'x', secretAccessKey: 'y', sessionToken: 'z' }, 'us-east-1') as any;
  expect(await client.config.maxAttempts()).toBe(1);
});

it('snapshot: one volume, the three tags', async () => {
  const ec2 = answering({ SnapshotId: 'snap-1', $metadata: { requestId: 'req-1' } });
  expect(await createSnapshot(ec2 as never, { ...target, volumeId: 'vol-1' })).toEqual({ kind: 'accepted', value: { snapshotId: 'snap-1' }, requestId: 'req-1' });
  const [command] = ec2.send.mock.calls[0] as unknown as [CreateSnapshotCommand];
  expect(command).toBeInstanceOf(CreateSnapshotCommand);
  expect(command.input).toMatchObject({ VolumeId: 'vol-1', TagSpecifications: [{ ResourceType: 'snapshot', Tags: [
    { Key: 'devcontrol:created-by', Value: 'devcontrol-remediation' }, { Key: 'devcontrol:approval-id', Value: 'approval-1' }, { Key: 'devcontrol:instance-id', Value: 'i-1' }] }] });
});

it('stop: one instance and no option; the state before it is reported', async () => {
  const ec2 = answering({ StoppingInstances: [{ InstanceId: 'i-1', PreviousState: { Name: 'running' } }], $metadata: {} });
  expect(await stopInstance(ec2 as never, target)).toEqual({ kind: 'accepted', value: { previous: 'running' }, requestId: null });
  const [command] = ec2.send.mock.calls[0] as unknown as [StopInstancesCommand];
  expect(command).toBeInstanceOf(StopInstancesCommand);
  expect(command.input).toEqual({ InstanceIds: ['i-1'] });
});

it('an answer without what it must hold is unknown, and nothing is sent twice', async () => {
  for (const answer of [{}, { StoppingInstances: [{ InstanceId: 'i-2', PreviousState: { Name: 'running' } }] }, awsError('InternalError', 500), new Error('socket hang up')]) {
    const ec2 = answering(answer);
    expect(await stopInstance(ec2 as never, target)).toEqual({ kind: 'unknown' });
    expect(ec2.send).toHaveBeenCalledTimes(1);
  }
  expect(await createSnapshot(answering({}) as never, { ...target, volumeId: 'vol-1' })).toEqual({ kind: 'unknown' });
});

it.each([
  ['UnauthorizedOperation', 403, 'access_denied'], ['RequestLimitExceeded', 503, 'throttled'], ['OperationNotPermitted', 400, 'stop_protected'], ['IncorrectInstanceState', 400, 'wrong_state'],
  ['SnapshotLimitExceeded', 400, 'limit_reached'], ['InvalidInstanceID.NotFound', 400, 'not_found'], ['KMSKeyNotAccessibleFault', 400, 'kms_refused'], ['SomethingNew', 400, 'rejected'],
])('%s (%i) is a refusal: %s', (name, status, code) => {
  expect(classifyWriteError(awsError(name, status))).toEqual({ kind: 'rejected', code, requestId: 'req-1' });
});

it.each([['ServiceUnavailable', 503], ['InternalError', 500], ['TimeoutError', undefined], ['AbortError', undefined], ['RequestTimeout', 408], ['ECONNRESET', undefined], ['Throttling', undefined]])('%s (%s) is unknown', (name, status) => {
  expect(classifyWriteError(awsError(name, status))).toEqual({ kind: 'unknown' });
});
