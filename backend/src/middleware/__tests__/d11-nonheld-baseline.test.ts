/**
 * D11 billing-hold truth, commit 1: today's NON-HELD behaviour, pinned at the base commit (4799ac68)
 * BEFORE any D11 change (Stage A §11.1, §12.1; locked mock inventory row keep-nonheld). Nothing here
 * may change while D11 is built: a workspace that is not on a billing hold must get the same
 * resource-limit 402 body, byte for byte, and the same upgradeAvailable as before.
 *
 * Reused, not duplicated: plan-counts-pr6a.test.ts ("overByPlan … the body exactly as before", live
 * routes), plan-source.test.ts (upgradeAvailableOf by plan source), stripe-trial.test.ts (actions.showUpgrade),
 * subscription-limits.middleware.test.ts (max_users interpretation), services-limit.test.ts (services 402).
 *
 * DB-free: the real checkResourceLimit runs on canned organization rows and counts, so each body is
 * compared as the exact JSON string the route sends (key order included).
 */
const db = { org: {} as Record<string, unknown>, services: 0, users: 0, deployments: 0, aws: 0 };

jest.mock('../../config/database', () => ({
  pool: {
    query: jest.fn(async (text: string) => {
      if (/FROM organizations/.test(text)) return { rows: [db.org] };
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
import { checkResourceLimit, entitlementFields, upgradeAvailableOf, type ResourceLimitType } from '../subscription.middleware';

type Org = {
  subscription_tier: string; stripe_subscription_id?: string | null; subscription_status?: string | null;
  billing_lifecycle_state?: string | null; grace_period_ends_at?: string | null;
  max_services?: number | null; max_users?: number | null; max_deployments_per_month?: number | null;
};

function orgRow(o: Org) {
  return {
    id: 'org-d11-baseline',
    subscription_tier: o.subscription_tier,
    stripe_subscription_id: o.stripe_subscription_id ?? null,
    subscription_status: o.subscription_status ?? 'active',
    billing_lifecycle_state: o.billing_lifecycle_state ?? 'healthy',
    grace_period_ends_at: o.grace_period_ends_at ?? null,
    max_services: o.max_services ?? null,
    max_users: o.max_users ?? null,
    max_deployments_per_month: o.max_deployments_per_month ?? null,
  };
}

/** The 402 body checkResourceLimit sends, as the JSON string on the wire; null when it calls next(). */
async function refusal(org: Org, counts: Partial<Omit<typeof db, 'org'>>, type: ResourceLimitType, incrementBy: number): Promise<{ status: number; body: string } | null> {
  Object.assign(db, { services: 0, users: 0, deployments: 0, aws: 0 }, counts, { org: orgRow(org) });
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const next = jest.fn();
  const req = { user: { userId: 'u-1', organizationId: 'org-d11-baseline', role: 'owner' }, organizationId: 'org-d11-baseline' } as unknown as Request;
  await checkResourceLimit(type, incrementBy)(req, { status } as unknown as Response, next as unknown as NextFunction);
  if (next.mock.calls.length > 0) {
    expect(status).not.toHaveBeenCalled();
    return null;
  }
  expect(json).toHaveBeenCalledTimes(1);
  return { status: status.mock.calls[0][0], body: JSON.stringify(json.mock.calls[0][0]) };
}

const FUTURE = new Date(Date.now() + 5 * 86_400_000).toISOString();

describe('D11 baseline: the resource-limit 402 body of a workspace that is not held, byte for byte', () => {
  it('aws_resources, Visibility (free), 21 of 20 (checkDiscoveryLimit: incrementBy 0)', async () => {
    expect(await refusal({ subscription_tier: 'free' }, { aws: 21 }, 'aws_resources', 0)).toEqual({
      status: 402,
      body: '{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"aws_resources","currentUsage":21,"maxLimit":20,"tier":"free","message":"You have reached your AWS resources limit (21/20). Upgrade to add more AWS resources."},"upgrade":{"cta":"Upgrade to starter to increase your AWS resources limit.","url":"/settings/billing?upgrade=starter","nextTier":"starter","currentLimit":20,"nextLimit":60}}',
    });
  });

  it('aws_resources, Cost Control (starter) active subscription, 61 of 60', async () => {
    expect(await refusal({ subscription_tier: 'starter', stripe_subscription_id: 'sub_test_d11a' }, { aws: 61 }, 'aws_resources', 0)).toEqual({
      status: 402,
      body: '{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"aws_resources","currentUsage":61,"maxLimit":60,"tier":"starter","message":"You have reached your AWS resources limit (61/60). Upgrade to add more AWS resources."},"upgrade":{"cta":"Upgrade to pro to increase your AWS resources limit.","url":"/settings/billing?upgrade=pro","nextTier":"pro","currentLimit":60,"nextLimit":500}}',
    });
  });

  it('aws_resources, a canceled (terminal) Cost Control subscription: free, no hold, 25 of 20', async () => {
    expect(await refusal({ subscription_tier: 'starter', stripe_subscription_id: 'sub_test_d11b', subscription_status: 'canceled' }, { aws: 25 }, 'aws_resources', 0)).toEqual({
      status: 402,
      body: '{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"aws_resources","currentUsage":25,"maxLimit":20,"tier":"free","message":"You have reached your AWS resources limit (25/20). Upgrade to add more AWS resources."},"upgrade":{"cta":"Upgrade to starter to increase your AWS resources limit.","url":"/settings/billing?upgrade=starter","nextTier":"starter","currentLimit":20,"nextLimit":60}}',
    });
  });

  it('users (invite), Visibility (free), 1 of 1 plus one', async () => {
    expect(await refusal({ subscription_tier: 'free' }, { users: 1 }, 'users', 1)).toEqual({
      status: 402,
      body: '{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"users","currentUsage":1,"maxLimit":1,"tier":"free","message":"You have reached your users limit (1/1). Upgrade to add more users."},"upgrade":{"cta":"Upgrade to starter to increase your users limit.","url":"/settings/billing?upgrade=starter","nextTier":"starter","currentLimit":1,"nextLimit":5}}',
    });
  });

  it('users (invite), Cost Control in a running grace period (stored plan kept), 5 of 5 plus one', async () => {
    expect(await refusal({ subscription_tier: 'starter', stripe_subscription_id: 'sub_test_d11c', subscription_status: 'past_due', billing_lifecycle_state: 'grace_period', grace_period_ends_at: FUTURE }, { users: 5 }, 'users', 1)).toEqual({
      status: 402,
      body: '{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"users","currentUsage":5,"maxLimit":5,"tier":"starter","message":"You have reached your users limit (5/5). Upgrade to add more users."},"upgrade":{"cta":"Upgrade to pro to increase your users limit.","url":"/settings/billing?upgrade=pro","nextTier":"pro","currentLimit":5,"nextLimit":10}}',
    });
  });

  it('deployments (POST /api/deployments), Visibility (free), 10 of 10 plus one', async () => {
    expect(await refusal({ subscription_tier: 'free' }, { deployments: 10 }, 'deployments', 1)).toEqual({
      status: 402,
      body: '{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"deployments","currentUsage":10,"maxLimit":10,"tier":"free","message":"You have reached your deployments this month limit (10/10). Upgrade to add more deployments this month."},"upgrade":{"cta":"Upgrade to starter to increase your deployments this month limit.","url":"/settings/billing?upgrade=starter","nextTier":"starter","currentLimit":10,"nextLimit":50}}',
    });
  });

  it('deployments, Optimization Engine (pro) trialing, 500 of 500 plus one', async () => {
    expect(await refusal({ subscription_tier: 'pro', stripe_subscription_id: 'sub_test_d11d', subscription_status: 'trialing' }, { deployments: 500 }, 'deployments', 1)).toEqual({
      status: 402,
      body: '{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"deployments","currentUsage":500,"maxLimit":500,"tier":"pro","message":"You have reached your deployments this month limit (500/500). Upgrade to add more deployments this month."},"upgrade":{"cta":"Upgrade to enterprise to increase your deployments this month limit.","url":"/settings/billing?upgrade=enterprise","nextTier":"enterprise","currentLimit":500,"nextLimit":-1}}',
    });
  });

  it('services through checkResourceLimit (no route uses it), Visibility, 5 of 5 plus one', async () => {
    expect(await refusal({ subscription_tier: 'free' }, { services: 5 }, 'services', 1)).toEqual({
      status: 402,
      body: '{"success":false,"error":"Resource limit reached","code":"RESOURCE_LIMIT_REACHED","details":{"resourceType":"services","currentUsage":5,"maxLimit":5,"tier":"free","message":"You have reached your services limit (5/5). Upgrade to add more services."},"upgrade":{"cta":"Upgrade to starter to increase your services limit.","url":"/settings/billing?upgrade=starter","nextTier":"starter","currentLimit":5,"nextLimit":20}}',
    });
  });

  it('Revenue Protection (unlimited) and under-limit workspaces are let through, nothing sent', async () => {
    expect(await refusal({ subscription_tier: 'enterprise', stripe_subscription_id: 'sub_test_d11e' }, { aws: 9999, users: 99, deployments: 9999 }, 'aws_resources', 0)).toBeNull();
    expect(await refusal({ subscription_tier: 'enterprise', stripe_subscription_id: 'sub_test_d11e' }, { users: 99 }, 'users', 1)).toBeNull();
    expect(await refusal({ subscription_tier: 'free' }, { aws: 20 }, 'aws_resources', 0)).toBeNull();
    expect(await refusal({ subscription_tier: 'starter', stripe_subscription_id: 'sub_test_d11f' }, { deployments: 49 }, 'deployments', 1)).toBeNull();
  });
});

describe('D11 baseline: upgradeAvailable for workspaces that are not held (organization responses; billing summary showUpgrade)', () => {
  const full = (o: Org) => orgRow(o);
  it.each([
    // stored tier, subscription, status, lifecycle, upgrade offered today
    ['free, no subscription', { subscription_tier: 'free' }, true],
    ['Cost Control, active subscription', { subscription_tier: 'starter', stripe_subscription_id: 'sub_test_1' }, true],
    ['Cost Control, trialing', { subscription_tier: 'starter', stripe_subscription_id: 'sub_test_2', subscription_status: 'trialing' }, true],
    ['Cost Control, past_due in a running grace period', { subscription_tier: 'starter', stripe_subscription_id: 'sub_test_3', subscription_status: 'past_due', billing_lifecycle_state: 'grace_period', grace_period_ends_at: FUTURE }, true],
    ['Cost Control, unpaid in a running grace period', { subscription_tier: 'starter', stripe_subscription_id: 'sub_test_4', subscription_status: 'unpaid', billing_lifecycle_state: 'grace_period', grace_period_ends_at: FUTURE }, true],
    ['Cost Control, canceled (terminal: free, no hold)', { subscription_tier: 'starter', stripe_subscription_id: 'sub_test_5', subscription_status: 'canceled' }, true],
    ['Optimization Engine, active', { subscription_tier: 'pro', stripe_subscription_id: 'sub_test_6' }, true],
    ['Revenue Protection, active (top plan)', { subscription_tier: 'enterprise', stripe_subscription_id: 'sub_test_7' }, false],
    ['Cost Control set up by our team (managed)', { subscription_tier: 'starter' }, false],
  ] as const)('%s: entitlementHold null, upgradeAvailable as today', (_label, org, upgrade) => {
    expect(upgradeAvailableOf(full(org))).toBe(upgrade);
    expect(entitlementFields(full(org))).toMatchObject({ entitlementHold: null, upgradeAvailable: upgrade });
  });
});
