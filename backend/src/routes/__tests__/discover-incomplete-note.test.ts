/**
 * The incomplete-results note reads as clean approved sentences for every combination of its
 * parts (PR-P2b re-check, N2): the parts are stored with "; " between them, and the note once
 * showed that separator after a full stop ("...with the reference.; Cost analysis: ...").
 *
 * The real route and the real text functions; sign-in, the plan and rate limits and the scan
 * itself are stubbed, so no database is used. Expected texts are written out here in full.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

jest.mock('../../middleware/auth.middleware', () => ({
  ...jest.requireActual('../../middleware/auth.middleware'),
  authenticateToken: (req: any, _res: unknown, next: () => void) => { req.organizationId = 'org'; next(); },
}));
jest.mock('../../middleware/rbac.middleware', () => ({
  ...jest.requireActual('../../middleware/rbac.middleware'),
  requireMember: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
jest.mock('../../middleware/subscription.middleware', () => ({
  ...jest.requireActual('../../middleware/subscription.middleware'),
  checkDiscoveryLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
jest.mock('../../middleware/rateLimiter', () => ({
  ...jest.requireActual('../../middleware/rateLimiter'),
  discoveryRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import servicesRoutes from '../services.routes';
import { AWSResourceDiscoveryService, withMultiRegionAtStart } from '../../services/awsResourceDiscovery';
import { OLD_DISCOVERY_FAILED_MESSAGES, approvedDiscoveryMessages, publicDiscoveryErrorMessage } from '../../services/discovery-job-messages';

const STEPS = "Some discovery steps didn't complete, so these results may be incomplete. Run discovery again.";
const STEPS_LIVE = `${STEPS} If it keeps happening, contact support with the reference.`;
const COST = 'Cost analysis: none of the checks completed.';
const PLATFORM = 'DevControl cannot reach AWS right now. This is not a problem with your AWS account or role; please try again shortly.';
const LEASE_LOST = 'Discovery was interrupted because another scan took over. Results will update on the next sync.';
const INTERRUPTED = 'Discovery was interrupted before it finished. It will run again on the next sync.';
const THROTTLED = 'AWS is limiting requests right now. This is temporary. Wait a few minutes, then try again.';
const UNAVAILABLE = "AWS was unavailable or didn't answer in time. This is usually temporary. Wait a few minutes, then try again.";
const EARLIER = "This failed earlier. Details of failures from before this update aren't shown. Run it again to get a current result.";
const WHOLE = "DevControl couldn't check any AWS Region in this scan. Run it again. If it keeps happening, contact support with the reference. Reference: DC-BCDFGHJKLMNP.";

/** Every kind of part a job's text can hold: as stored, and as shown. Two failed steps, since they read as one. */
const PARTS: ReadonlyArray<{ stored: string; shown: string }> = [
  { stored: 'EC2: access_denied', shown: STEPS },
  { stored: 'S3: throttled', shown: STEPS },
  { stored: COST, shown: COST },
  { stored: PLATFORM, shown: PLATFORM },
  { stored: LEASE_LOST, shown: LEASE_LOST },
  { stored: INTERRUPTED, shown: INTERRUPTED },
  { stored: THROTTLED, shown: THROTTLED },
  { stored: UNAVAILABLE, shown: UNAVAILABLE },
  { stored: OLD_DISCOVERY_FAILED_MESSAGES[0], shown: EARLIER },
  { stored: WHOLE, shown: WHOLE },
];

/** Every non-empty set of parts, in both orders. */
const COMBINATIONS = Array.from({ length: 2 ** PARTS.length - 1 }, (_, i) => PARTS.filter((_part, bit) => ((i + 1) >> bit) & 1))
  .flatMap((parts) => (parts.length > 1 ? [parts, [...parts].reverse()] : [parts]));

/** The approved texts, each once, as sentences one after another. A scan that failed as a whole shows that alone. */
function approved(parts: typeof PARTS): string {
  if (parts.some(({ shown }) => shown === WHOLE)) return WHOLE;
  return [...new Set(parts.map(({ shown }) => shown))].join(' ');
}

function expectClean(text: string) {
  for (const bad of ['.;', '..', ' .', ';;', '; ;', ' ;', '  ']) expect(text).not.toContain(bad);
  expect(text).toBe(text.trim());
  expect(text).toMatch(/\.$/);
}

it('the parts include every approved message', () => {
  expect(PARTS.map(({ stored }) => stored)).toEqual(expect.arrayContaining([...approvedDiscoveryMessages()]));
  expect(COMBINATIONS).toHaveLength(2 * 1023 - PARTS.length);
});

it('the jobs list: every combination is exactly the approved text', () => {
  for (const parts of COMBINATIONS) {
    const text = publicDiscoveryErrorMessage(parts.map(({ stored }) => stored).join('; '))!;
    expect(text).toBe(approved(parts));
    expectClean(text);
  }
});

describe('POST /api/services/discover', () => {
  let server: Server;
  beforeAll(async () => {
    const app = express().use('/api/services', servicesRoutes);
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));
  beforeEach(() => { for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());

  async function discover(errors: string[]): Promise<{ errors: string[]; errorReference?: string }> {
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverOrJoin').mockResolvedValue(withMultiRegionAtStart(
      { job_id: 'job', resources_discovered: 0, resources_updated: 0, resources_deleted: 0, errors, warnings: [] }, false));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/services/discover`, { method: 'POST' });
    expect(res.status).toBe(200);
    return await res.json() as { errors: string[]; errorReference?: string };
  }

  it("the reviewer's case: a step failed and no cost check completed", async () => {
    const body = await discover(['EC2: access_denied', COST]);
    expect(body.errors).toEqual([`${STEPS_LIVE} ${COST} Reference: ${body.errorReference}.`]);
  });

  it('every combination is exactly the approved text, with one reference', async () => {
    for (const parts of COMBINATIONS) {
      const body = await discover(parts.map(({ stored }) => stored));
      const text = approved(parts);
      // The whole failure has its reference already; the platform message alone is answered without one.
      const expected = text === WHOLE || text === PLATFORM ? text : `${text.replace(STEPS, STEPS_LIVE)} Reference: ${body.errorReference}.`;
      expect(body.errors).toEqual([expected]);
      expectClean(body.errors[0]);
    }
  }, 60_000);

  it('nothing failed: no note', async () => expect((await discover([])).errors).toEqual([]));
});
