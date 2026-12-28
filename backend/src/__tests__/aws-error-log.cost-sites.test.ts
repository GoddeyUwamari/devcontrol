/**
 * S-1 (review-logs/connect/ce-not-ready-stage-a.md §5), the Cost Explorer call sites: a
 * refused Cost Explorer read is logged by the error's name, status and request ID only,
 * never AWS's message (which names the assumed-role ARN and the account ID). What each
 * caller answers, throws or retries is unchanged; only the log line is checked here.
 *
 * Cost Explorer, STS and the database are stubs (no AWS or database call). Identifiers
 * are AWS's documented placeholders.
 */
const mockCostExplorerSend = jest.fn();

jest.mock('@aws-sdk/client-sts', () => ({
  ...jest.requireActual('@aws-sdk/client-sts'),
  STSClient: class {
    send = jest.fn(async () => ({ Credentials: { AccessKeyId: 'ASIATESTTEMP', SecretAccessKey: 'test-secret', SessionToken: 'test-session' } }));
  },
}));
jest.mock('@aws-sdk/client-cost-explorer', () => ({
  ...jest.requireActual('@aws-sdk/client-cost-explorer'),
  CostExplorerClient: class {
    send = (...args: unknown[]) => mockCostExplorerSend(...args);
  },
}));
jest.mock('../config/database', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import type { Pool } from 'pg';
import awsCostService, { AWSCostService } from '../services/aws-cost.service';
import { StatsController } from '../controllers/stats.controller';
import { InfrastructureController } from '../controllers/infrastructure.controller';
import { ACCOUNT_ROW } from '../controllers/__tests__/dashboard-money-fixtures';

const ACCOUNT = '111122223333';
const SESSION_ARN = `arn:aws:sts::${ACCOUNT}:assumed-role/DevControlReadOnly/devcontrol-session`;
const EMAIL = 'billing-owner@example.com';
const AWS_MESSAGE = `User: ${SESSION_ARN} is not authorized to perform: ce:GetCostAndUsage (contact ${EMAIL})`;
const REQUEST_ID = 'abcdabcd-abcd-4abc-8abc-abcdabcdabcd';
const LOGGED = `AccessDeniedException (http=400, fault=client, retries=0, requestId=${REQUEST_ID})`;

function accessDenied(): Error {
  return Object.assign(new Error(AWS_MESSAGE), {
    name: 'AccessDeniedException',
    $fault: 'client',
    $metadata: { httpStatusCode: 400, attempts: 1, requestId: REQUEST_ID },
  });
}

let logs: jest.SpyInstance[];

function allLogText(): string {
  return logs.flatMap((spy) => spy.mock.calls).map((args) => args.map((a: unknown) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')).join('\n');
}

/** The line starting with `prefix` carries the formatted error, and no line carries AWS's text. */
function expectLoggedByNameOnly(prefix: string): void {
  const line = (console.error as unknown as jest.Mock).mock.calls.find((args) => String(args[0]).startsWith(prefix));
  expect(line).toEqual([prefix, LOGGED]);
  const text = allLogText();
  expect(text).not.toContain(AWS_MESSAGE);
  expect(text).not.toContain('is not authorized');
  expect(text).not.toContain(SESSION_ARN);
  expect(text).not.toContain(ACCOUNT);
  expect(text).not.toContain(EMAIL);
}

function response() {
  const res: Record<string, jest.Mock> = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

beforeEach(() => {
  logs = [jest.spyOn(console, 'error').mockImplementation(() => {}), jest.spyOn(console, 'warn').mockImplementation(() => {}), jest.spyOn(console, 'log').mockImplementation(() => {})];
  mockCostExplorerSend.mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('S-1 call sites on the Cost Explorer path', () => {
  it('aws-cost.service fetchMonthlyCosts: "Error fetching monthly costs:" names the error; the error is still rethrown unchanged', async () => {
    mockCostExplorerSend.mockRejectedValue(accessDenied());
    const service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);

    const thrown = await service.fetchMonthlyCosts(ACCOUNT_ROW.org_id).catch((e: unknown) => e);

    expect((thrown as Error).message).toBe(AWS_MESSAGE);
    expectLoggedByNameOnly('Error fetching monthly costs:');
  });

  it('stats.controller getCostTrend: "Error fetching cost trend:" names the error; the 502 is unchanged', async () => {
    jest.spyOn(awsCostService, 'fetchCostTrend').mockRejectedValue(accessDenied());
    const res = response();

    await new StatsController({ query: jest.fn() } as never).getCostTrend({ user: { organizationId: 'org-placeholder' }, query: {} } as never, res as never);

    expect(res.status).toHaveBeenCalledWith(502);
    expectLoggedByNameOnly('Error fetching cost trend:');
  });

  it('infrastructure.controller syncAWS: the reference line names the error', async () => {
    jest.spyOn(awsCostService, 'fetchMonthlyCostsWithConnection').mockRejectedValue(accessDenied());
    const region = process.env.AWS_REGION;
    process.env.AWS_REGION = 'us-east-1';
    const res = response();
    try {
      await new InfrastructureController().syncAWS({ user: { organizationId: 'org-placeholder' }, body: {}, query: {} } as never, res as never);
    } finally {
      if (region === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = region;
    }

    expect(res.status).toHaveBeenCalledWith(502);
    const lines = (console.error as unknown as jest.Mock).mock.calls.filter((args) => String(args[0]).startsWith('[ErrorReference]'));
    expect(lines).toEqual([[expect.stringMatching(/^\[ErrorReference\] reference=DC-[A-Z]{12} surface=infrastructure\.sync_aws code=access_denied /)]]);
    expect(lines[0][0].endsWith(` detail=${LOGGED}`)).toBe(true);
    expect(allLogText()).not.toContain(AWS_MESSAGE);
  });
});
