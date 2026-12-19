'use client';

import { useState } from 'react';
import type { Subscription } from '@/types/billing';
import { openCustomerPortal } from '@/lib/services/stripe.service';
import { useIsBillingAdmin } from '@/lib/hooks/use-current-role';
import { PLAN_DISPLAY_NAME, type PaidTier } from '@/lib/plan/plan-names';

/**
 * The two red billing-hold banners (payment and subscription inactive), extracted from
 * SubscriptionStatus unchanged in markup so the upgrade page shows the same ones (D11 locked mock
 * r2.1, HoldBanner; Q10, FD-6). Which one shows is the server's entitlementHold.
 *
 * Who sees what (mock HoldBanner, `button = who === 'owner'`):
 *  - an owner/admin whose plan has a Stripe subscription (actions.manageSubscription): the sentence
 *    and "Manage Billing" (Customer Portal);
 *  - an owner/admin without one (a plan our team manages): the sentence alone (FD-6);
 *  - anyone else: the sentence and "Ask an organization owner or admin to update billing."
 */
/** The customer-facing plan name; never the internal tier id. (Moved here from subscription-status.tsx, which re-exports it.) */
export function planDisplayName(tier: string): string {
  return Object.prototype.hasOwnProperty.call(PLAN_DISPLAY_NAME, tier)
    ? PLAN_DISPLAY_NAME[tier as PaidTier]
    : 'Visibility';
}

const BANNER_STYLE = {
  backgroundColor: 'rgba(220, 38, 38, 0.08)',
  border: '1px solid #DC2626',
  borderRadius: '0.75rem',
  padding: '0.875rem 1rem',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '0.75rem',
  marginBottom: '1rem',
} as const;

function useHoldBannerAction(subscription: Subscription) {
  const [portalLoading, setPortalLoading] = useState(false);
  // Opening the Customer Portal is owner/admin-only server-side (StripeController.requireBillingAdmin),
  // and only a Stripe subscription has a portal to open.
  const canManageBilling = useIsBillingAdmin();
  const canOpenPortal = canManageBilling && subscription.actions?.manageSubscription === true;

  const handleOpenPortal = async () => {
    setPortalLoading(true);
    try {
      const result = await openCustomerPortal();
      if (result.success && result.data?.url) {
        window.location.href = result.data.url;
      }
    } finally {
      setPortalLoading(false);
    }
  };

  const button = canOpenPortal ? (
    <button
      onClick={handleOpenPortal}
      disabled={portalLoading}
      style={{
        flexShrink: 0,
        fontSize: '0.75rem',
        fontWeight: 600,
        color: '#991b1b',
        border: '1px solid #DC2626',
        borderRadius: '0.5rem',
        padding: '0.375rem 0.75rem',
        background: 'transparent',
        cursor: portalLoading ? 'not-allowed' : 'pointer',
        opacity: portalLoading ? 0.6 : 1,
        whiteSpace: 'nowrap',
      }}
    >
      {portalLoading ? 'Loading…' : 'Manage Billing'}
    </button>
  ) : null;

  return { canManageBilling, button };
}

/** isRestricted (grace expired, or explicitly restricted): the server's entitlementHold when the summary carries it; isRestricted is the older field. */
export function isPaymentHold(subscription: Subscription): boolean {
  return subscription.plan ? subscription.plan.entitlementHold === 'payment' : subscription.isRestricted === true;
}

export function isSubscriptionInactiveHold(subscription: Subscription): boolean {
  return subscription.plan?.entitlementHold === 'subscription_inactive';
}

export function PaymentHoldBanner({ subscription }: { subscription: Subscription }) {
  const { canManageBilling, button } = useHoldBannerAction(subscription);
  if (!isPaymentHold(subscription)) return null;
  return (
    <div style={BANNER_STYLE}>
      <p style={{ fontSize: '0.875rem', color: '#991b1b', margin: 0, lineHeight: 1.4 }}>
        <strong>Access restricted due to a payment issue.</strong>
        {' '}Your {planDisplayName(subscription.tier)} plan and billing history are preserved -- resolve
        payment to restore full access.
        {!canManageBilling && ' Ask an organization owner or admin to update billing.'}
      </p>
      {button}
    </div>
  );
}

export function InactiveHoldBanner({ subscription }: { subscription: Subscription }) {
  const { canManageBilling, button } = useHoldBannerAction(subscription);
  if (!isSubscriptionInactiveHold(subscription)) return null;
  return (
    <div style={BANNER_STYLE}>
      <p style={{ fontSize: '0.875rem', color: '#991b1b', margin: 0, lineHeight: 1.4 }}>
        Your {planDisplayName(subscription.tier)} subscription isn&apos;t active, so paid features are paused. Complete or
        resume it in Manage Billing.
        {!canManageBilling && ' Ask an organization owner or admin to update billing.'}
      </p>
      {button}
    </div>
  );
}

/** Both hold banners (at most one shows: a workspace has one hold at a time), for the upgrade page (FD-3..FD-5). */
export function HoldBanners({ subscription }: { subscription: Subscription }) {
  return (
    <>
      <PaymentHoldBanner subscription={subscription} />
      <InactiveHoldBanner subscription={subscription} />
    </>
  );
}
