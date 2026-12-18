/**
 * D11 billing-hold truth, server (Q2, Q8, Q9, FD-1; locked mock r2.1 render.tsx:41-46, :373, :449).
 *
 * While the server's entitlement decision (entitlementOf) holds an organization:
 *  - upgradeAvailableOf, so entitlementFields.upgradeAvailable and the billing summary's
 *    actions.showUpgrade, is false;
 *  - a resource-limit 402 keeps its status, envelope and details fields, adds details.reason
 *    (BILLING_RESTRICTED | SUBSCRIPTION_INACTIVE) and the exact held sentence with the real
 *    used/max as details.message, and drops the upgrade block.
 * A hold is never inferred from an ordinary resource-limit response: a workspace whose limit is
 * the Free one for another reason (a canceled subscription, a free plan) keeps today's body
 * (d11-nonheld-baseline.test.ts pins those byte for byte).
 *
 * DB-free: the real checkResourceLimit and billingSummaryOf run on canned rows and counts; each
 * body is compared as the exact JSON string the route sends (key order included).
 */
const db = { org: {} as Record<string, unknown>, services: 0, users: 0, deployments: 0, aws: 0 };

jest.mock('../../config/database', () => ({
  pool: {
    query: jest.fn(async (text: string) => {
      if (/FROM organizations/.test(text)) return { rows: [db.org] };
      if (/COUNT\(\*\)::int AS used FROM services/.test(text)) return { rows: [{ used: db.services }] };
      if (/FROM services/.test(text)) return { rows: [{ count: String(db.services) }] };
      if (/FROM organization_memberships/.test(text)) return { rows: [{ count: String(db.users) }] };
      if (/FROM deployments/.test(text)) return { rows: [{ count: String(db.deployments) }] };
      throw new Error(`unexpected statement: ${text}`);
    }),
  },
}));
jest.mock('../../repositories/multi-region-switch.repository', () => ({
  readDiscoveryScope: jest.fn(async () => ({ limited: false })),
}));
jest.mock('../../repositories/plan-count.repository', () => ({
  ...jest.requireActual('../../repositories/plan-count.repository'),
  countPlanResources: jest.fn(async () => ({
    used: db.aws, notCountedFromEarlierScans: 0, notCountedBillingHold: 0, notCountedNotOnPlan: 0, notCountedDefaultVpcs: 0,
  })),
}));

import type { Request, Response, NextFunction } from 'express';
import stripeService from '../../services/stripe.service';
import { billingSummaryOf } from '../../services/billing-summary.service';
import {
  BILLING_HOLD_LIMIT_MESSAGE, checkResourceLimit, entitlementFields, entitlementOf, upgradeAvailableOf, type ResourceLimitType,
} from '../subscription.middleware';

type Org = {
  subscription_tier: string; stripe_subscription_id?: string | null; subscription_status?: string | null;
  billing_lifecycle_state?: string | null; grace_period_ends_at?: string | null;
  max_services?: number | null; max_users?: number | null; max_deployments_per_month?: number | null;
};

function orgRow(o: Org) {
  return {
    id: 'org-d11-held',
    subscription_tier: o.subscription_tier,
    stripe_subscription_id: o.stripe_subscription_id ?? null,
    subscription_status: o.subscription_status ?? 'active',
    billing_lifecycle_state: o.billing_lifecycle_state ?? 'healthy',
    grace_period_ends_at: o.grace_period_ends_at ?? null,
    max_services: o.max_services ?? null,
    max_users: o.max_users ?? null,
    max_deployments_per_month: o.max_deployments_per_month ?? null,
    payment_failed_at: null,
    subscription_cancel_at_period_end: false,
    trial_used_at: null,
    trial_eligible: false,
  };
}

async function refusal(org: Org, counts: Partial<Omit<typeof db, 'org'>>, type: ResourceLimitType, incrementBy: number): Promise<{ status: number; body: string } | null> {
  Object.assign(db, { services: 0, users: 0, deployments: 0, aws: 0 }, counts, { org: orgRow(org) });
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const next = jest.fn();
  const req = { user: { userId: 'u-1', organizationId: 'org-d11-held', role: 'owner' }, organizationId: 'org-d11-held' } as unknown as Request;
  await checkResourceLimit(type, incrementBy)(req, { status } as unknown as Response, next as unknown as NextFunction);
  if (next.mock.calls.length > 0) {
    expect(status).not.toHaveBeenCalled();
    return null;
  }
  expect(json).toHaveBeenCalledTimes(1);
  return { status: status.mock.calls[0][0], body: JSON.stringify(json.mock.calls[0][0]) };
}

const PAST = new Date(Date.now() - 5 * 86_400_000).toISOString();
const TAIL = "Your payment needs attention, so the Visibility plan's limits apply until it's resolved.";

/** Two ways to each hold, every one with a paid stored plan and its own stored limits (ignored while held). */
const HELD: ReadonlyArray<readonly [string, Org, 'BILLING_RESTRICTED' | 'SUBSCRIPTION_INACTIVE']> = [
  ['Cost Control, restricted (payment)', { subscription_tier: 'starter', stripe_subscription_id: 'sub_test_h1', subscription_status: 'past_due', billing_lifecycle_state: 'restricted', max_users: 5, max_deployments_per_month: 50 }, 'BILLING_RESTRICTED'],
  ['Optimization Engine, grace deadline passed (payment)', { subscription_tier: 'pro', stripe_subscription_id: 'sub_test_h2', subscription_status: 'past_due', billing_lifecycle_state: 'grace_period', grace_period_ends_at: PAST, max_users: 10 }, 'BILLING_RESTRICTED'],
  ['Optimization Engine, unpaid outside a grace period (payment)', { subscription_tier: 'pro', stripe_subscription_id: 'sub_test_h3', subscription_status: 'unpaid' }, 'BILLING_RESTRICTED'],
  ['Cost Control, incomplete (subscription inactive)', { subscription_tier: 'starter', stripe_subscription_id: 'sub_test_h4', subscription_status: 'incomplete', max_users: 5 }, 'SUBSCRIPTION_INACTIVE'],
  ['Revenue Protection, paused (subscription inactive)', { subscription_tier: 'enterprise', stripe_subscription_id: 'sub_test_h5', subscription_status: 'paused' }, 'SUBSCRIPTION_INACTIVE'],
];

describe('D11: the locked P strings (render.tsx:42-46), verbatim', () => {
  it('q9, team-held and deploy-held with the real numbers', () => {
    expect(BILLING_HOLD_LIMIT_MESSAGE.aws_resources(25, 20)).toBe(`You've reached your AWS resources limit (25/20). ${TAIL}`)
    expect(BILLING_HOLD_LIMIT_MESSAGE.aws_resources(25, 20)).toBe("You've reached your AWS resources limit (25/20). Your payment needs attention, so the Visibility plan's limits apply until it's resolved.")
    expect(BILLING_HOLD_LIMIT_MESSAGE.users(5, 1)).toBe("You've reached your team member limit (5/1). Your payment needs attention, so the Visibility plan's limits apply until it's resolved.")
    expect(BILLING_HOLD_LIMIT_MESSAGE.deployments(14, 10)).toBe("You've reached your monthly deployment limit (14/10). Your payment needs attention, so the Visibility plan's limits apply until it's resolved.")
  });
});

describe('D11: resource-limit 402 while held, both reasons × each resource type, real used/max', () => {
  describe.each(HELD)('%s', (_label, org, reason) => {
    it('the fixture is held, for this reason, by the server\'s one decision', () => {
      expect(entitlementOf(orgRow(org)).hold).toBe(reason === 'BILLING_RESTRICTED' ? 'payment' : 'subscription_inactive');
    });

    it('aws_resources (checkDiscoveryLimit, incrementBy 0): 25 of the Visibility 20 — reason, q9, no upgrade block', async () => {
      expect(await refusal(org, { aws: 25 }, 'aws_resources', 0)).toEqual({
        status: 402,
        body: `{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"aws_resources","currentUsage":25,"maxLimit":20,"tier":"free","reason":"${reason}","message":"You've reached your AWS resources limit (25/20). ${TAIL}"}}`,
      });
    });

    it('aws_resources, a different count: 37 of 20, the real numbers in the sentence', async () => {
      const r = await refusal(org, { aws: 37 }, 'aws_resources', 0);
      expect(JSON.parse(r!.body).details).toEqual({ resourceType: 'aws_resources', currentUsage: 37, maxLimit: 20, tier: 'free', reason, message: `You've reached your AWS resources limit (37/20). ${TAIL}` });
    });

    it('users (invite, incrementBy 1): 5 of the Visibility 1 — reason, team-held, no upgrade block', async () => {
      expect(await refusal(org, { users: 5 }, 'users', 1)).toEqual({
        status: 402,
        body: `{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"users","currentUsage":5,"maxLimit":1,"tier":"free","reason":"${reason}","message":"You've reached your team member limit (5/1). ${TAIL}"}}`,
      });
    });

    it('deployments (record, incrementBy 1): 14 of the Visibility 10 — reason, deploy-held, no upgrade block', async () => {
      expect(await refusal(org, { deployments: 14 }, 'deployments', 1)).toEqual({
        status: 402,
        body: `{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"deployments","currentUsage":14,"maxLimit":10,"tier":"free","reason":"${reason}","message":"You've reached your monthly deployment limit (14/10). ${TAIL}"}}`,
      });
    });

    it('deployments exactly at the limit (10 of 10, one more refused): 10/10 in the sentence', async () => {
      const r = await refusal(org, { deployments: 10 }, 'deployments', 1);
      expect(JSON.parse(r!.body).details.message).toBe(`You've reached your monthly deployment limit (10/10). ${TAIL}`);
    });

    it('under the Visibility limits: let through, nothing sent', async () => {
      expect(await refusal(org, { aws: 20 }, 'aws_resources', 0)).toBeNull();
      expect(await refusal(org, { users: 0 }, 'users', 1)).toBeNull();
      expect(await refusal(org, { deployments: 9 }, 'deployments', 1)).toBeNull();
    });

    it('services (no route uses checkResourceLimit for it; no held sentence in the mock): today\'s body, unchanged', async () => {
      const r = await refusal(org, { services: 5 }, 'services', 1);
      expect(r!.status).toBe(402);
      expect(JSON.parse(r!.body)).toEqual({
        success: false, error: 'Resource limit reached', code: 'RESOURCE_LIMIT_REACHED',
        details: { resourceType: 'services', currentUsage: 5, maxLimit: 5, tier: 'free', message: 'You have reached your services limit (5/5). Upgrade to add more services.' },
        upgrade: { cta: 'Upgrade to starter to increase your services limit.', url: '/settings/billing?upgrade=starter', nextTier: 'starter', currentLimit: 5, nextLimit: 20 },
      });
    });

    it('upgradeAvailableOf and entitlementFields.upgradeAvailable: false', () => {
      expect(upgradeAvailableOf(orgRow(org))).toBe(false);
      expect(entitlementFields(orgRow(org))).toEqual({ effectiveTier: 'free', entitlementHold: reason === 'BILLING_RESTRICTED' ? 'payment' : 'subscription_inactive', upgradeAvailable: false });
    });

    it('billing summary actions.showUpgrade: false (selfServe and manageSubscription unchanged)', async () => {
      db.org = orgRow(org);
      const summary = await billingSummaryOf('org-d11-held');
      expect(summary!.plan.entitlementHold).toBe(reason === 'BILLING_RESTRICTED' ? 'payment' : 'subscription_inactive');
      expect(summary!.actions.showUpgrade).toBe(false);
      expect(summary!.actions.manageSubscription).toBe(true);
    });
  });
});

describe('D11: a hold is never inferred from the limit', () => {
  it('a canceled Cost Control (Free limits, no hold): today\'s body with the upgrade block, no reason', async () => {
    const r = await refusal({ subscription_tier: 'starter', stripe_subscription_id: 'sub_test_c1', subscription_status: 'canceled' }, { aws: 25 }, 'aws_resources', 0);
    const body = JSON.parse(r!.body);
    expect(body.details.reason).toBeUndefined();
    expect(body.details.message).toBe('You have reached your AWS resources limit (25/20). Upgrade to add more AWS resources.');
    expect(body.upgrade).toMatchObject({ nextTier: 'starter', currentLimit: 20, nextLimit: 60 });
  });

  it('a stored-free organization with a restricted lifecycle (nothing withheld, so no hold): today\'s body; upgrade offered', async () => {
    const org = { subscription_tier: 'free', billing_lifecycle_state: 'restricted' };
    expect(entitlementOf(orgRow(org)).hold).toBeNull();
    const body = JSON.parse((await refusal(org, { users: 1 }, 'users', 1))!.body);
    expect(body.details.reason).toBeUndefined();
    expect(body.upgrade).toBeDefined();
    expect(upgradeAvailableOf(orgRow(org))).toBe(true);
  });
});

beforeEach(() => {
  jest.spyOn(stripeService, 'getSubscription').mockRejectedValue(Object.assign(new Error('no stripe in tests'), { name: 'StripeConnectionError' }));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});
