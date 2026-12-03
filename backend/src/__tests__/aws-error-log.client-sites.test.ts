/**
 * S-1 (review-logs/connect/ce-not-ready-stage-a.md §5), call sites that log a failed AWS
 * SDK call directly: each line names the error (awsErrorForLog: name, status, fault,
 * retries, request ID) and never carries AWS's message, the assumed-role ARN, the account
 * ID or an email. What each function returns is unchanged and checked alongside.
 *
 * Every client is a stub whose send() rejects; no AWS call is made. Identifiers are AWS's
 * documented placeholders.
 */
import type { EC2Client } from '@aws-sdk/client-ec2';
import type { IAMClient } from '@aws-sdk/client-iam';
import type { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import type { BackupClient } from '@aws-sdk/client-backup';
import type { S3Client } from '@aws-sdk/client-s3';
import { ComplianceScannerService } from '../services/complianceScanner';
import { fetchMetricDataBatch } from '../services/cloudwatch-metric-batch.util';
import { getLambdaUsageOverWindow } from '../services/lambda-usage.util';
import { checkAwsBackupRecoveryPoints } from '../services/aws-backup-evidence.util';
import costOptimizationService from '../services/cost-optimization.service';
import { AWSClientFactory } from '../services/aws-client-factory.service';

const ACCOUNT = '111122223333';
const SESSION_ARN = `arn:aws:sts::${ACCOUNT}:assumed-role/DevControlReadOnly/devcontrol-session`;
const EMAIL = 'billing-owner@example.com';
const AWS_MESSAGE = `User: ${SESSION_ARN} is not authorized to perform this operation (contact ${EMAIL})`;
const REQUEST_ID = 'abcdabcd-abcd-4abc-8abc-abcdabcdabcd';
const RESOURCE_ARN = 'arn:aws:ec2:us-east-1::volume/vol-0123456789abcdef0';

function awsError(name: string, httpStatusCode: number): Error {
  return Object.assign(new Error(AWS_MESSAGE), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode, attempts: 1, requestId: REQUEST_ID },
  });
}
const formatted = (name: string, httpStatusCode: number) => `${name} (http=${httpStatusCode}, fault=client, retries=0, requestId=${REQUEST_ID})`;

/** A client stub: every send() rejects with `error`. */
const rejecting = <T>(error: Error): T => ({ send: jest.fn().mockRejectedValue(error), config: {} }) as unknown as T;

let logs: jest.SpyInstance[];

function allLogText(): string {
  return logs.flatMap((spy) => spy.mock.calls).map((args) => args.map((a: unknown) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')).join('\n');
}

/** The console.error line starting with `prefix` ends with the formatted error; no line carries AWS's text. */
function expectLoggedByNameOnly(prefix: string, expected: string): void {
  const line = (console.error as unknown as jest.Mock).mock.calls.find((args) => String(args[0]).startsWith(prefix));
  expect(line).toBeDefined();
  expect(line![line!.length - 1]).toBe(expected);
  const text = allLogText();
  expect(text).not.toContain(AWS_MESSAGE);
  expect(text).not.toContain('is not authorized');
  expect(text).not.toContain(SESSION_ARN);
  expect(text).not.toContain(ACCOUNT);
  expect(text).not.toContain(EMAIL);
}

beforeEach(() => {
  logs = [jest.spyOn(console, 'error').mockImplementation(() => {}), jest.spyOn(console, 'warn').mockImplementation(() => {}), jest.spyOn(console, 'log').mockImplementation(() => {})];
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('S-1 call sites that log a failed SDK call', () => {
  it('complianceScanner checkSecurityGroups', async () => {
    const result = await new ComplianceScannerService().checkSecurityGroups(rejecting<EC2Client>(awsError('UnauthorizedOperation', 403)), 'us-east-1');
    expect(result.complete).toBe(false);
    expectLoggedByNameOnly('[Compliance] checkSecurityGroups failed (partial results may still be usable):', formatted('UnauthorizedOperation', 403));
  });

  it('complianceScanner checkIAMSecurity', async () => {
    const result = await new ComplianceScannerService().checkIAMSecurity(rejecting<IAMClient>(awsError('AccessDenied', 403)));
    expect(result.complete).toBe(false);
    expectLoggedByNameOnly('[Compliance] checkIAMSecurity failed (partial results may still be usable):', formatted('AccessDenied', 403));
  });

  it('cloudwatch-metric-batch GetMetricData', async () => {
    const query = { id: 'q0', namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: [{ Name: 'InstanceId', Value: 'i-1234567890abcdef0' }], period: 3600, stat: 'Average' as const };
    const results = await fetchMetricDataBatch(rejecting<CloudWatchClient>(awsError('AccessDenied', 403)), [query], new Date(Date.now() - 86_400_000), new Date());
    expect(results.get('q0') ?? null).toBeNull();
    expectLoggedByNameOnly('[CloudWatch] GetMetricData batch request failed:', formatted('AccessDenied', 403));
  });

  it('lambda-usage CloudWatch read', async () => {
    const usage = await getLambdaUsageOverWindow(rejecting<CloudWatchClient>(awsError('AccessDenied', 403)), 'org-placeholder', null, 'fn-placeholder');
    expect(usage).toBeNull();
    expectLoggedByNameOnly('Error fetching CloudWatch usage for Lambda function fn-placeholder:', formatted('AccessDenied', 403));
  });

  it('aws-backup-evidence: an access denial', async () => {
    const result = await checkAwsBackupRecoveryPoints(rejecting<BackupClient>(awsError('AccessDeniedException', 403)), RESOURCE_ARN);
    expect(result).toBeNull();
    expectLoggedByNameOnly('[AWS Backup] Access denied checking recovery points for', formatted('AccessDeniedException', 403));
  });

  it('aws-backup-evidence: any other failure', async () => {
    const result = await checkAwsBackupRecoveryPoints(rejecting<BackupClient>(awsError('InternalFailure', 500)), RESOURCE_ARN);
    expect(result).toBeNull();
    expectLoggedByNameOnly('[AWS Backup] Failed to check recovery points for', formatted('InternalFailure', 500));
  });

  const detectors: Array<[string, string, (svc: any, error: Error) => Promise<unknown>]> = [
    ['detectUnusedElasticIPs', 'Error detecting unused Elastic IPs:', (svc, e) => svc.detectUnusedElasticIPs(rejecting<EC2Client>(e), 'us-east-1')],
    ['detectUnattachedEBSVolumes', 'Error detecting unattached EBS volumes:', (svc, e) => svc.detectUnattachedEBSVolumes(rejecting<EC2Client>(e), 'us-east-1')],
    ['detectGp2ToGp3Migrations', 'Error detecting gp2-to-gp3 migration opportunities:', (svc, e) => svc.detectGp2ToGp3Migrations(rejecting<EC2Client>(e), 'us-east-1')],
    ['detectReservedInstanceOpportunities', 'Error detecting RI opportunities:', (svc, e) => svc.detectReservedInstanceOpportunities(rejecting<EC2Client>(e), 'us-east-1')],
    ['detectS3LifecycleOptimization', 'Error detecting S3 lifecycle optimization opportunities:', (svc, e) => svc.detectS3LifecycleOptimization(rejecting<S3Client>(e), rejecting<CloudWatchClient>(e))],
    ['getBucketStandardStorageGB', 'Error fetching BucketSizeBytes for bucket-placeholder:', (svc, e) => svc.getBucketStandardStorageGB(rejecting<CloudWatchClient>(e), 'bucket-placeholder')],
  ];

  it.each(detectors)('cost-optimization %s', async (_name, prefix, run) => {
    await run(costOptimizationService, awsError('UnauthorizedOperation', 403));
    expectLoggedByNameOnly(prefix, formatted('UnauthorizedOperation', 403));
  });

  it('aws-client-factory validateCredentials: false, logged by name', async () => {
    jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(awsError('AccessDenied', 403));
    await expect(AWSClientFactory.validateCredentials('org-placeholder')).resolves.toBe(false);
    expectLoggedByNameOnly('AWS credential validation failed for org org-placeholder:', formatted('AccessDenied', 403));
  });
});
