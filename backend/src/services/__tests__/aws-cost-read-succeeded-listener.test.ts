/**
 * Cost Explorer not-ready fix, F4/F7: the cost service tells the successful-read listener
 * (setCostReadSucceededListener; server.ts registers afterCostExplorerReadSucceeded) about every
 * REAL successful Cost Explorer read (month to date, a trend range, the credit-evidence read),
 * with the connection row whose credentials made it, when the read started and that read's own
 * client; never about a cache hit or a failure; and the listener never delays or fails the read.
 * Cost Explorer, STS and the database are stubs (no AWS or database call).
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
jest.mock('../../config/database', () => ({ pool: { query: jest.fn() } }));

import * as fs from 'fs';
import * as path from 'path';
import type { Pool } from 'pg';
import { AWSCostService, setCostReadSucceededListener, type CostReadSucceededListener } from '../aws-cost.service';
import { ACCOUNT_ROW, ceLedgerResponse, type CeInput } from '../../controllers/__tests__/dashboard-money-fixtures';

const ORG = ACCOUNT_ROW.org_id;
type Sent = { input: CeInput };

let service: AWSCostService;
let listener: jest.Mock;

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
  jest.setSystemTime(new Date('2026-12-02T15:00:00Z'));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockCostExplorerSend.mockReset();
  mockCostExplorerSend.mockImplementation(async (command: Sent) => ceLedgerResponse(command.input));
  service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
  listener = jest.fn();
  setCostReadSucceededListener(listener as unknown as CostReadSucceededListener);
});

afterEach(() => {
  setCostReadSucceededListener(null);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const notEnabled = () => Object.assign(new Error('User not enabled for cost explorer access'), { name: 'AccessDeniedException' });

describe('the successful-read listener', () => {
  it('month to date: called once per real read, with the read\'s account row, start time and client; never on a cache hit', async () => {
    await service.fetchMonthlyCosts(ORG);
    expect(listener).toHaveBeenCalledTimes(1);
    const [read] = listener.mock.calls[0];
    expect(read).toMatchObject({ organizationId: ORG, account: ACCOUNT_ROW, readStartedAt: new Date('2026-12-02T15:00:00Z') });
    // The read's own client: the one the request just went through.
    expect(typeof read.costExplorer.send).toBe('function');
    await service.fetchMonthlyCosts(ORG);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('a trend range and the credit-evidence read each tell it too', async () => {
    await service.fetchCostTrend(ORG, '6mo');
    expect(listener).toHaveBeenCalledTimes(1);
    await service.fetchCreditRecordTypes(ORG, ACCOUNT_ROW as never, { start: '2026-11-01', end: '2026-12-01' });
    expect(listener).toHaveBeenCalledTimes(2);
    for (const [read] of listener.mock.calls) expect(read).toMatchObject({ organizationId: ORG, account: ACCOUNT_ROW });
  });

  it('never on a failed read (not enabled, throttled), and the read still fails as before', async () => {
    mockCostExplorerSend.mockRejectedValue(notEnabled());
    await expect(service.fetchMonthlyCosts(ORG)).rejects.toMatchObject({ name: 'AccessDeniedException' });
    mockCostExplorerSend.mockRejectedValue(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }));
    await expect(service.fetchCostTrend(ORG, '90d')).rejects.toMatchObject({ name: 'ThrottlingException' });
    expect(listener).not.toHaveBeenCalled();
  });

  it('a listener that throws or rejects never fails the read; its failure is logged by name only', async () => {
    setCostReadSucceededListener(() => { throw Object.assign(new Error('secret detail'), { name: 'BoomError' }); });
    await expect(service.fetchMonthlyCosts(ORG)).resolves.toMatchObject({ period: expect.any(Object) });
    setCostReadSucceededListener(() => Promise.reject(Object.assign(new Error('secret detail'), { name: 'LaterError' })));
    await expect(service.fetchCostTrend(ORG, '90d')).resolves.toEqual(expect.any(Array));
    await Promise.resolve();
    const logged = JSON.stringify((console.error as jest.Mock).mock.calls);
    expect(logged).toContain('BoomError');
    expect(logged).toContain('LaterError');
    expect(logged).not.toContain('secret detail');
  });

  it('the read does not wait for the listener', async () => {
    let release: () => void = () => {};
    setCostReadSucceededListener(() => new Promise<void>((resolve) => { release = resolve; }));
    await expect(service.fetchMonthlyCosts(ORG)).resolves.toBeDefined();
    release();
  });
});

describe('server.ts registers the F4/F7 follow-up as the listener', () => {
  it('setCostReadSucceededListener((read) => afterCostExplorerReadSucceeded(read))', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../server.ts'), 'utf8');
    expect(source).toContain("import { afterCostExplorerReadSucceeded } from './services/cost-explorer-ready';");
    expect(source).toContain('setCostReadSucceededListener((read) => afterCostExplorerReadSucceeded(read));');
  });
});
