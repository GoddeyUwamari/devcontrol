/** New audit events store a code for an error, never its text (PR-P). The scan path runs the real discovery service on live Postgres. */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { auditErrorCode } from '../audit-privacy';
import { AWSResourceDiscoveryService } from '../awsResourceDiscovery';
import { AWSClientFactory } from '../aws-client-factory.service';
import costOptimizationService from '../cost-optimization.service';
import { AccountSecurityFindingsRepository } from '../../repositories/account-security-findings.repository';
import { connectPlaceholderAccount, removePlaceholderAccounts, stubScanSource } from './helpers/scan-source';

const AWS_TEXT = 'User: arn:aws:sts::111122223333:assumed-role/DevControlRole/s is not authorized to perform: ec2:DescribeSecurityGroups';
const awsError = (name: string, httpStatusCode?: number) =>
  Object.assign(new Error(AWS_TEXT), { name, $fault: 'client', $metadata: { httpStatusCode } });

describe('auditErrorCode', () => {
  it.each([
    ['access_denied', awsError('AccessDeniedException', 403)],
    ['access_denied', awsError('SomethingNew', 403)],
    ['credentials', awsError('ExpiredToken', 403)],
    ['credentials', new Error(`AWS_NOT_CONNECTED: ${AWS_TEXT}`)],
    ['throttled', awsError('ThrottlingException', 400)],
    ['throttled', awsError('Other', 429)],
    ['timeout', Object.assign(new Error(AWS_TEXT), { name: 'TimeoutError' })],
    ['network', Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })],
    ['aws_service', awsError('InternalFailure', 500)],
    ['internal', new Error(AWS_TEXT)],
    ['internal', AWS_TEXT],
    ['internal', undefined],
  ])('%s', (code, error) => expect(auditErrorCode(error)).toBe(code));
});

it('no audit writer call passes an error message or an error object', () => {
  const root = path.join(__dirname, '..', '..');
  const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.includes('__tests__'));
  let calls = 0;
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const match of text.matchAll(/(?:auditEvents|securityAuditService|soc2CustomerEvidenceAuditService)\s*\.record\(|insertAuditEventInTransaction\(client, /g)) {
      const start = match.index!;
      let depth = 0;
      let end = text.indexOf('(', start);
      do { depth += text[end] === '(' ? 1 : text[end] === ')' ? -1 : 0; end += 1; } while (depth > 0);
      calls += 1;
      expect([file, text.slice(start, end).match(/\.message\b|\b(?:err|error)\b(?!\))|\.stack\b/)?.[0]]).toEqual([file, undefined]);
    }
  }
  expect(calls).toBeGreaterThan(20);
});

describe('a failed security scan', () => {
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
  });
  let orgId: string;
  beforeAll(async () => {
    const name = `scan-audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    orgId = (await pool.query(
      `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, 'free', 'free') RETURNING id`, [name])).rows[0].id;
    await connectPlaceholderAccount(pool, orgId);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await pool.query('DELETE FROM audit_logs WHERE organization_id = $1', [orgId]);
    await removePlaceholderAccounts(pool, [orgId]);
    await pool.query('DELETE FROM organizations WHERE id = $1', [orgId]);
    await pool.end();
  });

  it('stores the code and nothing else of the AWS error', async () => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
    stubScanSource();
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({
      enabled: true, region: 'us-east-1', costExplorer: {}, ec2: {}, rds: {}, s3: {}, cloudWatch: {}, lambda: {}, ecs: {}, elb: {}, eks: {},
      dynamodb: {}, cloudFront: {}, apiGateway: {}, elastiCache: {}, sqs: {}, sns: {}, iam: {}, resourceExplorer: {},
    } as never);
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({ observations: [], riRecommendations: [], riSucceeded: false, homeRegion: 'us-east-1' } as never);
    jest.spyOn(AccountSecurityFindingsRepository.prototype, 'reconcileScan').mockRejectedValue(awsError('AccessDenied', 403));
    await new AWSResourceDiscoveryService(pool).discoverAllResources(orgId);

    const events = async () => (await pool.query(`SELECT metadata FROM audit_logs WHERE organization_id = $1 AND action = 'security.scan.failed'`, [orgId])).rows;
    // The event is written beside the scan, not awaited by it.
    for (let i = 0; i < 50 && (await events()).length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await events()).toEqual([{ metadata: { error_code: 'access_denied' } }]);
  });
});
