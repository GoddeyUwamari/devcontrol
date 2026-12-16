import { useQuery } from '@tanstack/react-query';
import { getSubscription } from '@/lib/services/stripe.service';
import type { Subscription } from '@/types/billing';

export const BILLING_SUMMARY_KEY = 'billing-summary';

/**
 * Multi-region PR-6: the server's billing summary (GET /api/stripe/subscription, any member may read it)
 * for pages other than Billing: Services' All resources lines (only while the list carries held or
 * not-on-plan rows) and Infrastructure V2's Free banner (stored Free only). One cache entry per
 * organization. A failed read is an error, never an empty summary: callers then offer nothing (founder Q4).
 */
export function useBillingSummary(orgId: string | null | undefined, enabled: boolean) {
  return useQuery<Subscription>({
    queryKey: [BILLING_SUMMARY_KEY, orgId],
    queryFn: async () => {
      const result = await getSubscription();
      if (!result.success || !result.data) throw new Error('billing summary unavailable');
      return result.data;
    },
    enabled: enabled && !!orgId,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
