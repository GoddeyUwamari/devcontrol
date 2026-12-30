/** Server log lines carry neither AWS's own text nor a full account ID (PR-P2; inventory items 12-16). No database, no AWS. */
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import { LeaseLostError } from '../scan-lease';
import { ScanAlreadyRunningError } from '../scan-session';
import { fetchDynamoDBCapacityMetrics } from '../dynamodb-capacity-analysis.util';
import { errorSection } from '../ai-context-contract';
import { ActivityFeedService } from '../activity-feed.service';
import { errorHandler } from '../../middleware/error-handler';
import { arnForLog } from '../../utils/aws-error-log';

const ACCOUNT = '111122223333';
const DENIED = `User: arn:aws:sts::${ACCOUNT}:assumed-role/DevControlRole/s is not authorized to perform: planted-detail`;
const denied = () => Object.assign(new Error(DENIED), { name: 'AccessDeniedException', $fault: 'client', $metadata: { httpStatusCode: 403 } });
const LEAK = new RegExp(`${ACCOUNT}|planted-detail|not authorized`);

let logged: string[];
beforeEach(() => {
  logged = [];
  const text = (value: unknown) => (value instanceof Error ? `${value.message} ${value.stack}` : typeof value === 'object' ? JSON.stringify(value) : String(value));
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(text).join(' ')); });
});
afterEach(() => jest.restoreAllMocks());

it('item 12: a lost lease names the account by its last four digits', () => {
  const { message } = new LeaseLostError('lease_lost', { table: 'aws_scan_leases', organizationId: 'org-1', awsAccountId: ACCOUNT, scanKind: 'discovery' } as never);
  expect(message).toContain('account …3333');
  expect(message).not.toMatch(LEAK);
});

it('item 13: so does a scan that is already running', () => {
  const error = new ScanAlreadyRunningError('org-1', ACCOUNT);
  expect(error.message).toBe('SCAN_ALREADY_RUNNING: a scan for org org-1, account …3333 is already running');
  expect(error.awsAccountId).toBe(ACCOUNT); // the value code compares is unchanged
});

it('item 14: the DynamoDB metric failure reason, which is logged, has the error name and codes only', async () => {
  const result = await fetchDynamoDBCapacityMetrics({ send: async () => { throw denied(); } } as never, 'orders');
  expect(result).toEqual({ status: 'unavailable', reason: 'AccessDeniedException (http=403, fault=client)' });
});

it('item 15: a failed AI section', () => {
  const section = errorSection({ source: 'Costs' } as never, denied());
  expect(logged).toEqual(['[AI Context] Costs could not be retrieved: AccessDeniedException (http=403, fault=client)']);
  expect(JSON.stringify(section)).not.toMatch(LEAK);
});

it('item 16: a failed activity source', async () => {
  const service = Object.create(ActivityFeedService.prototype) as { runSource(label: string, fn: () => Promise<never>): Promise<unknown> };
  expect(await service.runSource('scans', async () => { throw denied(); })).toEqual([]);
  expect(logged).toEqual(['[Activity Feed] Skipping source "scans": AccessDeniedException (http=403, fault=client)']);
});

it('item 16: a resource ARN in a log line keeps its last four digits only', () => {
  expect(arnForLog(`arn:aws:s3:::logs-${ACCOUNT}`)).toBe('arn:aws:s3:::logs-…3333');
  expect(arnForLog(`arn:aws:ec2:us-east-1:${ACCOUNT}:instance/i-0abc`)).toBe('arn:aws:ec2:us-east-1:…3333:instance/i-0abc');
});

it.each([
  ['an AWS error', denied, 'AccessDeniedException (http=403, fault=client)'],
  ['any other error, redacted', () => new Error(`no row for ${ACCOUNT}`), 'no row for [account-id]'],
])('item 16: the last-resort error handler logs %s with its stack frames', async (_label, make, message) => {
  const app = express();
  app.get('/x', (_req, _res, next) => next(make()));
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/x`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  expect(logged).toHaveLength(1);
  expect(logged[0]).toContain(message);
  expect(logged[0]).toMatch(/"stack":"\s+at /);
  expect(logged[0]).not.toMatch(LEAK);
});
