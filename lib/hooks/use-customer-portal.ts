import { useState } from 'react';
import { toast } from 'sonner';
import { openCustomerPortal } from '@/lib/services/stripe.service';

/**
 * Multi-region PR-6 (FD-2, FD-R2): "Update billing" outside the Billing page opens the Stripe Customer
 * Portal, the same action as Billing's Manage Billing (settings/billing/page.tsx handleOpenPortal), with
 * the same error toasts. Show it only to owners/admins while the billing summary says
 * actions.manageSubscription; the server (StripeController.requireBillingAdmin) stays the boundary.
 */
export function useCustomerPortal() {
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    try {
      const result = await openCustomerPortal();
      if (result.success && result.data?.url) {
        window.location.href = result.data.url;
      } else {
        toast.error('Error', { description: result.error || 'Failed to open customer portal' });
        setBusy(false);
      }
    } catch (error: unknown) {
      toast.error('Error', { description: (error instanceof Error && error.message) || 'Failed to open customer portal' });
      setBusy(false);
    }
  };
  return { open, busy };
}
