/**
 * Stripe Controller
 * Handles Stripe payment and subscription HTTP requests
 */

import { Request, Response } from 'express';
import Stripe from 'stripe';
import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import stripeService, {
  isCheckoutTier,
  isBillingInterval,
  isSupportedPlan,
  isSalesLedTier,
  isTerminalSubscriptionStatus,
  isRefundReason,
  stripeIdOf,
  toStripeRefundReason,
  CHECKOUT_TIERS,
  BILLING_INTERVALS,
  SELF_SERVE_TIERS,
  TrialIntervalChangeError,
} from '../services/stripe.service';
import {
  CHECKOUT_SESSION_LIFETIME_SECONDS,
  attachCustomerIfAbsent,
  checkoutPlanKey,
  clearCheckoutReservation,
  clearCheckoutReservationForSession,
  readCheckoutState,
  recordCheckoutSession,
  replaceCheckoutReservation,
  tryReserveCheckout,
} from '../services/checkout-reservation.service';
import { pool } from '../config/database';
import { runWithOrgClient } from '../middleware/auth.middleware';
import { publicErrorMessage } from '../config/public-error-messages';
import { reportError } from '../services/error-reference';
import { OrganizationAccessError } from '../services/organization-authorization';
import { claimWebhookEvent, resolveWebhookEvent } from '../services/stripe-webhook-ledger.service';
import { trackFunnelEvent, trackFunnelEventOnce } from '../services/analyticsEvents';
import { isTrialEnabled } from '../config/trial';
import { billingSummaryOf, type BillingSummary } from '../services/billing-summary.service';
import {
  forgetSubscription,
  hasTrial,
  rememberSubscription,
  snapshotOf,
} from '../services/subscription-snapshot.service';

// Approved customer-facing copy (billing safety PR A). Each answer also
// carries a stable `code` for clients.
export const CONTACT_SALES_MESSAGE = 'Revenue Protection is set up with our team. Contact sales to get started.';
export const ALREADY_SUBSCRIBED_MESSAGE = 'This organization already has a subscription. Change plan from Billing settings.';
export const CHECKOUT_IN_PROGRESS_MESSAGE =
  'A checkout for this organization is already open. Finish it there, or try again in about 30 minutes.';
// Approved (trial PR, S3c): an organization on a plan our team set up does not
// start a self-serve subscription.
export const MANAGED_PLAN_MESSAGE = 'Your plan is set up and billed by our team. Contact us to make changes.';
// Existing change-plan text, reused for a billing-interval change during a trial.
const PLAN_NOT_AVAILABLE_MESSAGE = 'That plan is not available right now';

/** A subscription's billing period from its item (the API version in use has no top-level current_period_*). */
function periodOf(subscription: any): { currentPeriodStart?: Date; currentPeriodEnd?: Date } {
  const { currentPeriodStart, currentPeriodEnd } = snapshotOf(subscription);
  return {
    currentPeriodStart: currentPeriodStart !== null ? new Date(currentPeriodStart * 1000) : undefined,
    currentPeriodEnd: currentPeriodEnd !== null ? new Date(currentPeriodEnd * 1000) : undefined,
  };
}

/** What the reservation step decided for one Checkout request. */
type CheckoutReservationOutcome =
  | { kind: 'reserved'; reservationId: string; trialEligible: boolean }
  | { kind: 'existing_session'; sessionId: string; url: string }
  | { kind: 'already_subscribed' }
  | { kind: 'in_progress' };

/** How many times a request re-tries the reservation after finding it just freed. */
const MAX_RESERVATION_ATTEMPTS = 3;

// The only fields POST /api/refunds accepts from the client. `paymentId` is
// our own Payment.id, i.e. a Stripe invoice id -- never a payment_intent or
// charge id -- and is independently resolved/validated server-side against
// this organization's Stripe customer before anything is refunded. See
// issueRefund.
const ALLOWED_REFUND_FIELDS = new Set(['paymentId', 'amount', 'reason']);

// The only fields Checkout accepts from the client. Anything else --
// priceId, customerId, subscriptionId, amount, currency, line items,
// successUrl/cancelUrl, etc. -- is rejected outright rather than silently
// ignored, so an attempted bypass is observable (400) and testable instead
// of quietly having no effect.
const ALLOWED_CHECKOUT_FIELDS = new Set(['tier', 'billingInterval']);

/**
 * A Stripe refund id that is already recorded for a different organization
 * than the one it was just presented for. The message names the refund (so
 * the webhook ledger's failure row identifies it) but never an organization.
 */
export class RefundOwnershipConflictError extends Error {
  constructor(public readonly stripeRefundId: string) {
    super(`Refund ${stripeRefundId} is already recorded and could not be updated`);
    this.name = 'RefundOwnershipConflictError';
  }
}

const REFUND_ISSUED_NOT_RECORDED_MESSAGE =
  'The refund was issued but could not be recorded. Do not retry; contact support.';

/** Owner or admin of the caller's current workspace, by the role authenticate() read from their membership. */
const isBillingAdmin = (req: Request): boolean => req.user?.role === 'owner' || req.user?.role === 'admin';

/**
 * The plan answer (GET /api/stripe/subscription) without what it says about
 * payments: when one failed, the grace period that follows from it, and the
 * subscription's status, which can be 'past_due' or 'unpaid'. The fields are
 * left out for every member and viewer, whatever they hold, so a missing one
 * says nothing (founder ruling 2026-12-30). The plan, price, dates and limits stay.
 */
function withoutPaymentState<T extends BillingSummary['lifecycle'] & { status: unknown; subscription: BillingSummary['subscription'] }>(data: T) {
  const { status, billingLifecycleState, paymentFailedAt, graceEndsAt, isRestricted, subscription, ...plan } = data;
  if (!subscription) return { ...plan, subscription };
  const { status: subscriptionStatus, ...rest } = subscription;
  return { ...plan, subscription: rest };
}

export class StripeController {
  /**
   * Billing mutations (start checkout, cancel, resume, change plan, open
   * the Customer Portal) are restricted to organization owners/admins --
   * members and viewers can still read the plan (getSubscription)
   * but must not be able to mutate the whole organization's subscription.
   * Role comes exclusively from req.user.role, set server-side by
   * authenticate() from the caller's current organization membership --
   * never from the request body, query string, or headers. Mirrors the
   * existing requireAdminOrOwner inline-helper convention (see
   * remediation.routes.ts, cost-recommendations.routes.ts) rather than
   * route-level middleware, so it's exercised the same way every other
   * validation in this controller already is, and still protects the
   * method if it's ever called directly.
   */
  private requireBillingAdmin(req: Request, res: Response): boolean {
    if (!isBillingAdmin(req)) {
      res.status(403).json({
        success: false,
        error: 'Only organization owners and admins can manage billing.',
      });
      return false;
    }
    return true;
  }

  /**
   * Reading invoices, payments and refunds: the same owners and admins as
   * requireBillingAdmin (founder ruling PR-P3 D7), called before anything is
   * read. The answer is the approved text alone in `error`, with the reference
   * beside it; the log line names the route as declared, never the URL's ID.
   */
  private requireBillingReader(req: Request, res: Response): boolean {
    if (isBillingAdmin(req)) return true;
    const { code, reference } = reportError('billing.read', new OrganizationAccessError('Insufficient permissions', 403), {
      code: 'billing_access_denied',
    });
    res.status(403).json({ success: false, error: publicErrorMessage(code), code, reference });
    return false;
  }

  /** Revenue Protection is set up by sales: refused on every self-serve path. */
  private refuseContactSales(res: Response): void {
    res.status(400).json({ success: false, code: 'CONTACT_SALES', error: CONTACT_SALES_MESSAGE });
  }

  /**
   * Decide one Checkout request against the organization's reservation
   * (checkout-reservation.service for why each step is race-safe):
   *  - reservation taken: this request creates the session;
   *  - a billable subscription is recorded, or the open session has already
   *    completed: already subscribed;
   *  - the same plan is open: that session's URL;
   *  - a different plan is open: expire that session in Stripe and, only
   *    once Stripe has expired it, replace the reservation; if Stripe will
   *    not expire it, a checkout is in progress;
   *  - otherwise (a session still being created, or Stripe unreadable): a
   *    checkout is in progress.
   */
  private async acquireCheckoutReservation(organizationId: string, plan: string): Promise<CheckoutReservationOutcome> {
    for (let attempt = 0; attempt < MAX_RESERVATION_ATTEMPTS; attempt++) {
      const reserved = await tryReserveCheckout(organizationId, plan);
      if (reserved) return { kind: 'reserved', ...reserved };

      const state = await readCheckoutState(organizationId);
      if (!state) return { kind: 'in_progress' };
      if (state.hasBillableSubscription) return { kind: 'already_subscribed' };
      // Released between the two statements: try again.
      if (!state.reservationActive || !state.reservationId) continue;
      // The holder is still creating its session.
      if (!state.sessionId) return { kind: 'in_progress' };

      if (state.reservationPlan === plan) {
        let session: Stripe.Checkout.Session;
        try {
          session = await stripeService.retrieveCheckoutSession(state.sessionId);
        } catch {
          return { kind: 'in_progress' };
        }
        if (session.status === 'open' && session.url) {
          return { kind: 'existing_session', sessionId: session.id, url: session.url };
        }
        if (session.status === 'complete') return { kind: 'already_subscribed' };
        if (session.status === 'expired') {
          await clearCheckoutReservation(organizationId, state.reservationId);
          continue;
        }
        return { kind: 'in_progress' };
      }

      // A different plan: the open session must be expired first.
      let expired: Stripe.Checkout.Session;
      try {
        expired = await stripeService.expireCheckoutSession(state.sessionId);
      } catch {
        return { kind: 'in_progress' };
      }
      if (expired.status !== 'expired') return { kind: 'in_progress' };
      const replaced = await replaceCheckoutReservation(organizationId, state.reservationId, plan);
      return replaced ? { kind: 'reserved', ...replaced } : { kind: 'in_progress' };
    }
    return { kind: 'in_progress' };
  }

  /**
   * POST /api/stripe/create-checkout-session
   * Create a Stripe Checkout session for subscription
   */
  async createCheckoutSession(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
        return;
      }

      if (!this.requireBillingAdmin(req, res)) return;

      // The server is authoritative here: only a known tier + billing
      // interval are accepted from the client. The Stripe Price ID and the
      // success/cancel URLs are resolved/fixed server-side and are never
      // taken from the request body -- this prevents a caller from
      // checking out against an arbitrary price or redirecting elsewhere.
      const body = (req.body ?? {}) as Record<string, unknown>;
      const disallowedFields = Object.keys(body).filter(key => !ALLOWED_CHECKOUT_FIELDS.has(key));
      if (disallowedFields.length > 0) {
        res.status(400).json({
          success: false,
          error: `Unsupported field(s): ${disallowedFields.join(', ')}. Only "tier" and "billingInterval" are accepted.`,
        });
        return;
      }

      const { tier, billingInterval } = body;
      const organizationId = req.user.organizationId;

      if (!isCheckoutTier(tier)) {
        res.status(400).json({
          success: false,
          error: `A valid subscription tier is required (${CHECKOUT_TIERS.join(', ')})`,
        });
        return;
      }

      if (!isBillingInterval(billingInterval)) {
        res.status(400).json({
          success: false,
          error: `A valid billing interval is required (${BILLING_INTERVALS.join(', ')})`,
        });
        return;
      }

      // Revenue Protection is sales-led: never started self-serve, at any
      // cadence. Refused before any database or Stripe work.
      if (isSalesLedTier(tier)) {
        this.refuseContactSales(res);
        return;
      }

      if (!isSupportedPlan(tier, billingInterval)) {
        res.status(400).json({
          success: false,
          error: 'Enterprise does not support self-service annual billing. Contact sales for annual Enterprise pricing.',
        });
        return;
      }

      if (!organizationId) {
        res.status(400).json({
          success: false,
          error: 'Organization ID is required',
        });
        return;
      }

      // Get organization details
      const orgResult = await pool.query(
        'SELECT id, name, subscription_tier, stripe_subscription_id FROM organizations WHERE id = $1 AND deleted_at IS NULL',
        [organizationId]
      );

      if (orgResult.rows.length === 0) {
        res.status(404).json({
          success: false,
          error: 'Organization not found',
        });
        return;
      }

      const organization = orgResult.rows[0];

      // An organization on Revenue Protection changes its plan through sales.
      if (isSalesLedTier(organization.subscription_tier)) {
        this.refuseContactSales(res);
        return;
      }

      // A plan our team set up (no subscription recorded, a stored plan above
      // free) is never replaced by a self-serve subscription.
      if (!organization.stripe_subscription_id && (organization.subscription_tier || 'free') !== 'free') {
        res.status(400).json({ success: false, code: 'MANAGED_PLAN', error: MANAGED_PLAN_MESSAGE });
        return;
      }

      let priceId: string;
      try {
        priceId = stripeService.getPriceIdForPlan(tier, billingInterval);
      } catch (error) {
        console.error(`Checkout plan "${tier}/${billingInterval}" is not configured:`, error);
        res.status(500).json({
          success: false,
          error: 'Checkout is not available for this plan right now',
        });
        return;
      }

      // One open Checkout per organization (checkout-reservation.service).
      const outcome = await this.acquireCheckoutReservation(organizationId, checkoutPlanKey(tier, billingInterval));
      if (outcome.kind === 'already_subscribed') {
        res.status(409).json({ success: false, code: 'ALREADY_SUBSCRIBED', error: ALREADY_SUBSCRIBED_MESSAGE });
        return;
      }
      if (outcome.kind === 'in_progress') {
        res.status(409).json({ success: false, code: 'CHECKOUT_IN_PROGRESS', error: CHECKOUT_IN_PROGRESS_MESSAGE });
        return;
      }
      if (outcome.kind === 'existing_session') {
        // The same plan is already open: hand back that session (a double
        // click or a second tab lands on the same Checkout).
        res.status(200).json({ success: true, data: { sessionId: outcome.sessionId, url: outcome.url } });
        return;
      }
      const { reservationId } = outcome;
      // The free trial: the switch is on, the plan is self-serve, and the
      // organization was eligible in the statement that took this
      // reservation. Fixed for the reservation, so a retry with the same
      // idempotency key sends the same parameters. Nothing is consumed here:
      // the trial is claimed only once Stripe shows it on a subscription that
      // is verified as this organization's own (claimTrialFor).
      const trial = isTrialEnabled() && SELF_SERVE_TIERS.includes(tier) && outcome.trialEligible;

      // From here this request holds the reservation. Any failure before the
      // session is recorded releases it at once.
      let session: Stripe.Checkout.Session;
      let sessionExpiresAt: number;
      try {
        // Always the organization's existing customer; a customer is created
        // only inside a held reservation, and only if the organization has none.
        const state = await readCheckoutState(organizationId);
        let customerId = state?.stripeCustomerId ?? null;
        if (!customerId) {
          const customer = await stripeService.createCustomer(
            req.user.email || `org-${organizationId}@devcontrol.com`,
            organization.name,
            organizationId,
            { idempotencyKey: `customer-${reservationId}` }
          );
          customerId = await attachCustomerIfAbsent(organizationId, customer.id);
          if (customerId !== customer.id) {
            console.error(`[Billing] A Stripe customer was created for organization ${organizationId}, which already had one; the existing customer is used.`);
          }
        }

        // Fixed, server-controlled redirect targets -- never taken from the
        // request body.
        const successUrl = `${process.env.FRONTEND_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`;
        const cancelUrl = `${process.env.FRONTEND_URL}/billing/cancel`;

        sessionExpiresAt = Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_LIFETIME_SECONDS;
        session = await stripeService.createCheckoutSession(
          customerId,
          priceId,
          organizationId,
          successUrl,
          cancelUrl,
          { expiresAt: sessionExpiresAt, idempotencyKey: `checkout-${reservationId}`, trial }
        );
      } catch (error) {
        await clearCheckoutReservation(organizationId, reservationId).catch(clearError => {
          console.error(`[Billing] Could not release the checkout reservation for organization ${organizationId}:`, clearError instanceof Error ? clearError.message : clearError);
        });
        throw error;
      }

      if (!(await recordCheckoutSession(organizationId, reservationId, session.id, sessionExpiresAt))) {
        // The reservation is no longer this request's, so another checkout may
        // hold the organization: this session is never handed out (it lapses
        // unused at its expiry), and the caller is told a checkout is open.
        console.error(`[Billing] The checkout reservation for organization ${organizationId} changed before its session was recorded; the session was not returned.`);
        res.status(409).json({ success: false, code: 'CHECKOUT_IN_PROGRESS', error: CHECKOUT_IN_PROGRESS_MESSAGE });
        return;
      }

      // Funnel: fires only after Stripe actually creates the session --
      // never merely because the endpoint was requested (validation/price
      // resolution failures above return before reaching this line). Not
      // deduped: a customer abandoning and retrying checkout, or switching
      // tiers, is each a legitimate, distinct checkout_started event.
      await trackFunnelEvent({
        organizationId,
        userId: req.user.userId,
        eventName: 'checkout_started',
        properties: { tier, billingInterval },
      });

      res.status(200).json({
        success: true,
        data: {
          sessionId: session.id,
          url: session.url,
        },
      });
    } catch (error: any) {
      // The error stays in the server log; the response is a fixed message,
      // never the error's own text (it can name Stripe ids or internals).
      console.error('Error creating checkout session:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to create checkout session',
      });
    }
  }

  /**
   * POST /api/stripe/customer-portal
   * Create a Stripe Customer Portal session
   */
  async createCustomerPortal(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
        return;
      }

      if (!this.requireBillingAdmin(req, res)) return;

      const { returnUrl } = req.body;
      const organizationId = req.user.organizationId;

      if (!organizationId) {
        res.status(400).json({
          success: false,
          error: 'Organization ID is required',
        });
        return;
      }

      // Get organization with Stripe customer ID
      const orgResult = await pool.query(
        'SELECT stripe_customer_id FROM organizations WHERE id = $1',
        [organizationId]
      );

      if (orgResult.rows.length === 0) {
        res.status(404).json({
          success: false,
          error: 'Organization not found',
        });
        return;
      }

      const customerId = orgResult.rows[0].stripe_customer_id;

      if (!customerId) {
        res.status(400).json({
          success: false,
          error: 'No Stripe customer found. Please subscribe first.',
        });
        return;
      }

      // Create portal session
      const session = await stripeService.createPortalSession(
        customerId,
        returnUrl || `${process.env.FRONTEND_URL}/billing`
      );

      res.status(200).json({
        success: true,
        data: {
          url: session.url,
        },
      });
    } catch (error: any) {
      console.error('Error creating customer portal session:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to create customer portal session',
      });
    }
  }

  /**
   * GET /api/stripe/subscription
   * Get current subscription details
   */
  async getSubscription(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
        return;
      }

      // The billing summary (billing-summary.service): every value decided
      // on the server. The older top-level fields stay for the existing
      // readers: `tier` is the stored plan (also for a plan our team set up,
      // which used to read 'free'), `status` the recorded subscription's
      // status (null without one; never a made-up 'active').
      const summary = await billingSummaryOf(req.user.organizationId);
      if (!summary) {
        res.status(404).json({
          success: false,
          error: 'Organization not found',
        });
        return;
      }

      const data = {
        tier: summary.plan.storedTier,
        status: summary.subscription?.status ?? null,
        currentPeriodEnd: summary.subscription?.currentPeriodEnd ?? null,
        cancelAtPeriodEnd: summary.subscription?.cancelAtPeriodEnd ?? false,
        cancelAt: summary.subscription?.cancelAt ?? null,
        ...summary.lifecycle,
        plan: summary.plan,
        subscription: summary.subscription,
        trial: summary.trial,
        usage: summary.usage,
        actions: summary.actions,
      };
      res.status(200).json({ success: true, data: isBillingAdmin(req) ? data : withoutPaymentState(data) });
    } catch (error: any) {
      console.error('Error getting subscription:', error instanceof Error ? error.name : 'error');
      res.status(500).json({
        success: false,
        error: 'Failed to get subscription',
      });
    }
  }

  /**
   * POST /api/stripe/cancel-subscription
   * Cancel the current subscription
   */
  async cancelSubscription(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
        return;
      }

      if (!this.requireBillingAdmin(req, res)) return;

      const organizationId = req.user.organizationId;
      const { immediate } = req.body; // If true, cancel immediately; otherwise, at period end

      // Get organization subscription
      const orgResult = await pool.query(
        'SELECT stripe_subscription_id, subscription_status FROM organizations WHERE id = $1',
        [organizationId]
      );

      if (orgResult.rows.length === 0 || !orgResult.rows[0].stripe_subscription_id) {
        res.status(400).json({
          success: false,
          error: 'No active subscription found',
        });
        return;
      }

      // Idempotent short-circuit for a duplicate immediate-cancel request:
      // Stripe rejects re-canceling a subscription that's already fully
      // canceled (an invalid_request_error), which would otherwise surface
      // as a spurious failure for what is, from the caller's perspective, a
      // harmless retry (e.g. a duplicate click, or a request that raced the
      // one that already succeeded). Report the current, already-canceled
      // state directly instead of calling Stripe again. Not needed for the
      // cancel-at-period-end path -- Stripe's own
      // cancel_at_period_end=true update is naturally idempotent.
      if (immediate && orgResult.rows[0].subscription_status === 'canceled') {
        res.status(200).json({
          success: true,
          data: { status: 'canceled', cancelAtPeriodEnd: false, cancelAt: null },
        });
        return;
      }

      const subscriptionId = orgResult.rows[0].stripe_subscription_id;

      // Cancel subscription
      let subscription;
      if (immediate) {
        subscription = await stripeService.cancelSubscription(subscriptionId);
      } else {
        subscription = await stripeService.cancelSubscriptionAtPeriodEnd(subscriptionId);
      }

      // Update database. The local entitlement projection must transition
      // synchronously with a successful *immediate* cancellation -- Stripe
      // has already fully canceled the subscription by the time this call
      // returns, so the organization must not retain paid-tier access
      // until customer.subscription.deleted eventually arrives (webhook
      // delivery is asynchronous, not instantaneous, and can be delayed by
      // Stripe's own retry backoff if our endpoint is briefly unreachable).
      // Only reached after the Stripe call above has actually succeeded --
      // if it throws, this is never reached and no local state changes,
      // which is what keeps a failed Stripe cancellation from ever
      // desynchronizing local entitlement.
      //
      // customer.subscription.deleted (see handleSubscriptionDeleted below)
      // remains the reconciliation/confirmation path for this, and is
      // idempotent against it: updateOrganizationSubscription only
      // rewrites tier/limits when the tier is actually changing, so the
      // webhook re-asserting 'free' after this call already set it is a
      // no-op there. It's also still the *sole* correction path if this
      // synchronous update never runs at all (e.g. a crash between the
      // Stripe call succeeding and this write) -- that handler doesn't
      // depend on this one having run.
      //
      // cancel-at-period-end intentionally does NOT downgrade the tier
      // here (`tier: undefined` leaves it untouched) -- the organization
      // correctly keeps paid access until the period actually ends, and
      // that transition remains driven by Stripe's own scheduled
      // cancellation firing customer.subscription.updated/.deleted later.
      // asOf: new Date() -- this is a synchronous, authoritative write: the
      // Stripe API call just above already confirmed this state server-side,
      // so it's always at least as fresh as anything a webhook could report
      // about the same change, and it still advances the ordering mark so a
      // later stale customer.subscription.updated can't undo it (see
      // StripeService.updateOrganizationSubscription).
      const cancelWrite = await stripeService.updateOrganizationSubscription(organizationId, {
        status: subscription.status,
        tier: immediate ? 'free' : undefined,
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
      }, { asOf: new Date() }, { subscriptionId, match: 'canonical' });
      if (cancelWrite.applied) rememberSubscription(subscription);

      res.status(200).json({
        success: true,
        data: {
          status: subscription.status,
          cancelAtPeriodEnd: subscription.cancel_at_period_end,
          cancelAt: subscription.cancel_at,
        },
      });
    } catch (error: any) {
      console.error('Error canceling subscription:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to cancel subscription',
      });
    }
  }

  /**
   * POST /api/stripe/change-plan
   * Upgrade or downgrade an existing subscription's tier and/or billing
   * interval. Same server-authoritative validation as
   * createCheckoutSession -- only tier + billingInterval are accepted from
   * the client, and the target Price ID is resolved server-side via
   * getPriceIdForPlan, never taken from the request body.
   */
  async changePlan(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
        return;
      }

      if (!this.requireBillingAdmin(req, res)) return;

      const body = (req.body ?? {}) as Record<string, unknown>;
      const disallowedFields = Object.keys(body).filter(key => !ALLOWED_CHECKOUT_FIELDS.has(key));
      if (disallowedFields.length > 0) {
        res.status(400).json({
          success: false,
          error: `Unsupported field(s): ${disallowedFields.join(', ')}. Only "tier" and "billingInterval" are accepted.`,
        });
        return;
      }

      const { tier, billingInterval } = body;
      const organizationId = req.user.organizationId;

      if (!isCheckoutTier(tier)) {
        res.status(400).json({
          success: false,
          error: `A valid subscription tier is required (${CHECKOUT_TIERS.join(', ')})`,
        });
        return;
      }

      if (!isBillingInterval(billingInterval)) {
        res.status(400).json({
          success: false,
          error: `A valid billing interval is required (${BILLING_INTERVALS.join(', ')})`,
        });
        return;
      }

      // Never a self-serve switch to Revenue Protection.
      if (isSalesLedTier(tier)) {
        this.refuseContactSales(res);
        return;
      }

      if (!isSupportedPlan(tier, billingInterval)) {
        res.status(400).json({
          success: false,
          error: 'Enterprise does not support self-service annual billing. Contact sales for annual Enterprise pricing.',
        });
        return;
      }

      if (!organizationId) {
        res.status(400).json({
          success: false,
          error: 'Organization ID is required',
        });
        return;
      }

      // Get organization's existing subscription
      const orgResult = await pool.query(
        'SELECT stripe_subscription_id, subscription_tier FROM organizations WHERE id = $1',
        [organizationId]
      );

      // An organization on Revenue Protection never changes its plan itself:
      // its subscription is left exactly as sales set it up.
      if (orgResult.rows.length > 0 && isSalesLedTier(orgResult.rows[0].subscription_tier)) {
        this.refuseContactSales(res);
        return;
      }

      if (orgResult.rows.length === 0 || !orgResult.rows[0].stripe_subscription_id) {
        res.status(400).json({
          success: false,
          error: 'No active subscription found. Use create-checkout-session to start a new subscription.',
        });
        return;
      }

      const subscriptionId = orgResult.rows[0].stripe_subscription_id;

      let newPriceId: string;
      try {
        newPriceId = stripeService.getPriceIdForPlan(tier, billingInterval);
      } catch (error) {
        console.error(`Plan change to "${tier}/${billingInterval}" is not configured:`, error);
        res.status(500).json({
          success: false,
          error: 'That plan is not available right now',
        });
        return;
      }

      let subscription: Stripe.Subscription;
      try {
        subscription = await stripeService.updateSubscription(subscriptionId, newPriceId, billingInterval);
      } catch (error) {
        if (error instanceof TrialIntervalChangeError) {
          // The trial's end stays fixed: monthly <-> annual waits until the
          // trial is over. A tier change within the same interval is allowed.
          res.status(409).json({ success: false, code: 'TRIAL_INTERVAL_CHANGE', error: PLAN_NOT_AVAILABLE_MESSAGE });
          return;
        }
        throw error;
      }

      // Keep the DB in sync immediately rather than waiting for the
      // customer.subscription.updated webhook -- same pattern as
      // cancelSubscription/resumeSubscription below. asOf: new Date() -- see
      // cancelSubscription's identical comment above.
      const changeWrite = await stripeService.updateOrganizationSubscription(organizationId, {
        status: subscription.status,
        tier,
      }, { asOf: new Date() }, { subscriptionId, match: 'canonical' });
      if (changeWrite.applied) rememberSubscription(subscription);

      res.status(200).json({
        success: true,
        data: {
          status: subscription.status,
          tier,
          billingInterval,
        },
      });
    } catch (error: any) {
      console.error('Error changing subscription plan:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to change subscription plan',
      });
    }
  }

  /**
   * POST /api/stripe/resume-subscription
   * Resume a subscription that was set to cancel
   */
  async resumeSubscription(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
        return;
      }

      if (!this.requireBillingAdmin(req, res)) return;

      const organizationId = req.user.organizationId;

      // Get organization subscription
      const orgResult = await pool.query(
        'SELECT stripe_subscription_id FROM organizations WHERE id = $1',
        [organizationId]
      );

      if (orgResult.rows.length === 0 || !orgResult.rows[0].stripe_subscription_id) {
        res.status(400).json({
          success: false,
          error: 'No subscription found',
        });
        return;
      }

      const subscriptionId = orgResult.rows[0].stripe_subscription_id;

      // Resume subscription
      const subscription = await stripeService.resumeSubscription(subscriptionId);

      // Update database. asOf: new Date() -- see cancelSubscription's
      // identical comment above.
      const resumeWrite = await stripeService.updateOrganizationSubscription(organizationId, {
        status: subscription.status,
        cancelAtPeriodEnd: false,
      }, { asOf: new Date() }, { subscriptionId, match: 'canonical' });
      if (resumeWrite.applied) rememberSubscription(subscription);

      res.status(200).json({
        success: true,
        data: {
          status: subscription.status,
          cancelAtPeriodEnd: false,
        },
      });
    } catch (error: any) {
      console.error('Error resuming subscription:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to resume subscription',
      });
    }
  }

  /**
   * GET /api/stripe/invoices
   * Get customer invoices
   */
  async getInvoices(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
        return;
      }

      if (!this.requireBillingReader(req, res)) return;

      const organizationId = req.user.organizationId;

      // Get organization Stripe customer ID
      const orgResult = await pool.query(
        'SELECT stripe_customer_id FROM organizations WHERE id = $1',
        [organizationId]
      );

      if (orgResult.rows.length === 0 || !orgResult.rows[0].stripe_customer_id) {
        res.status(200).json({
          success: true,
          data: [],
        });
        return;
      }

      const customerId = orgResult.rows[0].stripe_customer_id;

      // Get invoices from Stripe
      let invoices = [];
      try {
        invoices = await stripeService.listInvoices(customerId, 20);
      } catch (stripeError: any) {
        // Customer may not exist in current Stripe environment
        console.warn('Could not fetch invoices from Stripe:', stripeError.message);
        res.status(200).json({ success: true, data: [] });
        return;
      }

      // amount_refunded/refund_status are derived from our own refunds
      // ledger -- the actual source of truth for what this app has
      // refunded -- rather than a Stripe Invoice field. The installed
      // Stripe API version (2025-12-15.clover) has no amount_refunded field
      // on Invoice at all (see node_modules/stripe/types/Invoices.d.ts), so
      // the previous `(invoice as any).amount_refunded` always read
      // undefined and refund_status was always null; this closes that gap
      // now that real refund tracking exists (see the `refunds` table).
      const invoiceIds = invoices.map(invoice => invoice.id).filter((id): id is string => !!id);
      const refundTotalsResult = invoiceIds.length > 0
        ? await pool.query(
            `SELECT stripe_invoice_id, COALESCE(SUM(amount), 0) AS refunded
             FROM refunds
             WHERE organization_id = $1 AND status = 'succeeded' AND stripe_invoice_id = ANY($2)
             GROUP BY stripe_invoice_id`,
            [organizationId, invoiceIds]
          )
        : { rows: [] as Array<{ stripe_invoice_id: string; refunded: string }> };
      const refundedByInvoice = new Map<string, number>(
        refundTotalsResult.rows.map(row => [row.stripe_invoice_id, parseInt(row.refunded, 10)])
      );

      res.status(200).json({
        success: true,
        data: invoices.map(invoice => {
          const amountRefunded = refundedByInvoice.get(invoice.id) ?? 0;
          return {
            id: invoice.id,
            number: invoice.number,
            status: invoice.status,
            amount_paid: invoice.amount_paid,
            currency: invoice.currency,
            created: invoice.created,
            pdfUrl: invoice.invoice_pdf,
            hostedUrl: invoice.hosted_invoice_url,
            amount_refunded: amountRefunded,
            refund_status: amountRefunded <= 0 ? null : (amountRefunded >= invoice.amount_paid ? 'full' : 'partial'),
          };
        }),
      });
    } catch (error: any) {
      console.error('Error getting invoices:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to get invoices',
      });
    }
  }

  /**
   * Maps a Stripe Invoice onto the pre-existing frontend `Payment` shape
   * (lib/types.ts). A "Payment" in this app IS a paid invoice -- Payment.id
   * is the Stripe invoice id, which is also what issueRefund below accepts
   * as `paymentId` and independently re-resolves/validates server-side.
   * paymentMethod/paymentMethodType are hardcoded to 'card': every Checkout
   * Session this app creates is `payment_method_types: ['card']` only (see
   * stripeService.createCheckoutSession), so this is factually accurate
   * today, not a guess -- revisit if another payment method type is ever
   * enabled.
   */
  private mapInvoiceToPayment(invoice: Stripe.Invoice): Record<string, unknown> {
    const customer = invoice.customer;
    const customerId = typeof customer === 'string' ? customer : customer?.id;
    const status = (() => {
      switch (invoice.status) {
        case 'paid': return 'succeeded';
        case 'open': return 'pending';
        case 'void': return 'cancelled';
        case 'uncollectible': return 'failed';
        default: return 'pending';
      }
    })();

    return {
      id: invoice.id,
      amount: invoice.amount_paid || invoice.amount_due,
      currency: invoice.currency,
      status,
      paymentMethod: 'card',
      paymentMethodType: 'card',
      invoiceId: invoice.id,
      customerId,
      customerName: invoice.customer_name ?? undefined,
      transactionId: invoice.number || invoice.id,
      description: invoice.description ?? undefined,
      createdAt: new Date(invoice.created * 1000).toISOString(),
      updatedAt: new Date(invoice.created * 1000).toISOString(),
      hostedUrl: invoice.hosted_invoice_url ?? undefined,
      pdfUrl: invoice.invoice_pdf ?? undefined,
    };
  }

  /**
   * Resolve the PaymentIntent id backing a paid invoice, under the
   * installed Stripe API version's InvoicePayment model (invoices no
   * longer carry a direct payment_intent/charge field -- see
   * stripeService.listInvoicePayments). Returns null if the invoice has no
   * paid/default InvoicePayment, or if that payment isn't PaymentIntent-
   * backed (e.g. a legacy charge-only payment) -- callers must treat null
   * as "not refundable through this path" rather than guess.
   */
  private async resolvePaymentIntentIdForInvoice(invoiceId: string): Promise<string | null> {
    const payments = await stripeService.listInvoicePayments(invoiceId);
    const paid = payments.find(p => p.status === 'paid') ?? payments.find(p => p.is_default);
    if (!paid || paid.payment.type !== 'payment_intent' || !paid.payment.payment_intent) {
      return null;
    }
    const pi = paid.payment.payment_intent;
    return typeof pi === 'string' ? pi : pi.id;
  }

  /**
   * Insert-or-update a refund row keyed on Stripe's own refund id -- the
   * single idempotency mechanism shared by issueRefund (direct issuance)
   * and the charge.refunded/refund.updated webhook handlers (redelivery
   * safety). A redelivered webhook, or a webhook arriving after our own
   * issueRefund already inserted the row, can only update `status`/
   * `updated_at` on the existing row -- it can never create a duplicate.
   *
   * The update arm is scoped to the same organization in the SQL itself
   * (refunds' RLS is not enforced for the table owner, so it is not the
   * boundary here). A refund id that already belongs to a different
   * organization is neither written nor returned: that is an error, logged
   * with both organization ids, and it throws so no caller reports success.
   */
  private async upsertRefundRecord(
    organizationId: string,
    refund: Stripe.Refund,
    extra: { invoiceId?: string | null; chargeId?: string | null; reasonDetail?: string; initiatedBy?: string } = {}
  ): Promise<Record<string, unknown> | null> {
    const paymentIntentId = typeof refund.payment_intent === 'string'
      ? refund.payment_intent
      : refund.payment_intent?.id;

    if (!paymentIntentId) {
      // Every refund this app issues is created against a resolved
      // PaymentIntent (see issueRefund); a refund with none is a legacy
      // charge-only refund this table isn't designed to hold. Log and skip
      // rather than violate the NOT NULL constraint or fabricate a value.
      console.warn(`Refund ${refund.id} has no payment_intent -- skipping persistence`);
      return null;
    }

    const chargeId = extra.chargeId
      ?? (typeof refund.charge === 'string' ? refund.charge : refund.charge?.id)
      ?? null;

    const result = await pool.query(
      `INSERT INTO refunds (
         organization_id, stripe_refund_id, stripe_payment_intent_id, stripe_charge_id,
         stripe_invoice_id, amount, currency, status, reason, reason_detail, initiated_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (stripe_refund_id) DO UPDATE SET
         status = EXCLUDED.status,
         updated_at = NOW()
       WHERE refunds.organization_id = EXCLUDED.organization_id
       RETURNING *`,
      [
        organizationId,
        refund.id,
        paymentIntentId,
        chargeId,
        extra.invoiceId ?? null,
        refund.amount,
        refund.currency,
        refund.status ?? 'pending',
        refund.reason ?? null,
        extra.reasonDetail ?? null,
        extra.initiatedBy ?? null,
      ]
    );

    if (result.rows.length === 0) {
      // Only reachable when the conflict arm's organization condition
      // blocked the update. The lookup below is for the log line only; its
      // result is never returned to a caller.
      const owner = await pool.query(
        'SELECT organization_id FROM refunds WHERE stripe_refund_id = $1',
        [refund.id]
      );
      console.error(
        `[refunds] CROSS-ORGANIZATION REFUND CONFLICT: refund ${refund.id} was presented for organization ` +
        `${organizationId} but is already recorded for organization ${owner.rows[0]?.organization_id ?? 'unknown'} ` +
        '-- nothing was written'
      );
      throw new RefundOwnershipConflictError(refund.id);
    }

    return result.rows[0];
  }

  private mapRefundRow(row: Record<string, any>): Record<string, unknown> {
    return {
      id: row.stripe_refund_id,
      paymentId: row.stripe_invoice_id ?? row.stripe_payment_intent_id,
      amount: row.amount,
      currency: row.currency,
      status: row.status,
      reason: row.reason_detail ?? row.reason ?? undefined,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  /**
   * GET /api/payments
   * List this organization's payments, derived from its Stripe invoices
   * (reusing stripeService.listInvoices rather than a second, duplicate
   * Stripe integration). Owner/admin only (requireBillingReader), like every
   * read of invoices, payments and refunds.
   */
  async listPayments(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      if (!this.requireBillingReader(req, res)) return;

      const organizationId = req.user.organizationId;
      const orgResult = await pool.query(
        'SELECT stripe_customer_id FROM organizations WHERE id = $1',
        [organizationId]
      );

      if (orgResult.rows.length === 0 || !orgResult.rows[0].stripe_customer_id) {
        res.status(200).json({ success: true, data: [] });
        return;
      }
      const customerId = orgResult.rows[0].stripe_customer_id;

      const query = req.query as Record<string, string | undefined>;
      const limitParam = parseInt(query.limit ?? '20', 10);
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 20;
      const pageParam = parseInt(query.page ?? '1', 10);
      const page = Number.isFinite(pageParam) && pageParam > 0 ? pageParam : 1;

      // Stripe's list API is cursor-paginated, not page-numbered -- walk
      // forward page-by-page (bounded) to resolve the requested page. Bounded
      // at 200 scanned invoices: this is an admin-facing history view, not a
      // full historical export, so unbounded deep pagination isn't worth the
      // added Stripe round-trips.
      const MAX_SCAN = 200;
      const need = Math.min(page * limit, MAX_SCAN);
      let invoices: Stripe.Invoice[] = [];
      try {
        let startingAfter: string | undefined;
        while (invoices.length < need) {
          const batchLimit = Math.min(100, need - invoices.length);
          const batch = await stripeService.listInvoices(customerId, batchLimit, startingAfter);
          if (batch.length === 0) break;
          invoices = invoices.concat(batch);
          startingAfter = batch[batch.length - 1].id;
          if (batch.length < batchLimit) break;
        }
      } catch (stripeError: any) {
        console.warn('Could not fetch payments from Stripe:', stripeError.message);
        res.status(200).json({ success: true, data: [] });
        return;
      }

      const pageInvoices = invoices.slice((page - 1) * limit, page * limit);
      let payments = pageInvoices.map(invoice => this.mapInvoiceToPayment(invoice));

      // Overlay refund status from our own ledger -- a fully-refunded
      // invoice is reported as status "refunded" rather than "succeeded".
      const invoiceIds = pageInvoices.map(i => i.id).filter((id): id is string => !!id);
      if (invoiceIds.length > 0) {
        const refundTotals = await pool.query(
          `SELECT stripe_invoice_id, COALESCE(SUM(amount), 0) AS refunded
           FROM refunds
           WHERE organization_id = $1 AND status = 'succeeded' AND stripe_invoice_id = ANY($2)
           GROUP BY stripe_invoice_id`,
          [organizationId, invoiceIds]
        );
        const refundedByInvoice = new Map<string, number>(
          refundTotals.rows.map((r: any) => [r.stripe_invoice_id, parseInt(r.refunded, 10)])
        );
        payments = payments.map(p => {
          const refunded = refundedByInvoice.get(p.id as string) ?? 0;
          if (refunded > 0 && refunded >= (p.amount as number)) {
            return { ...p, status: 'refunded' };
          }
          return p;
        });
      }

      const { status, startDate, endDate, minAmount, maxAmount, search } = query;
      if (status) payments = payments.filter(p => p.status === status);
      if (startDate) {
        const startSec = new Date(startDate).getTime() / 1000;
        payments = payments.filter(p => new Date(p.createdAt as string).getTime() / 1000 >= startSec);
      }
      if (endDate) {
        const endSec = new Date(endDate).getTime() / 1000;
        payments = payments.filter(p => new Date(p.createdAt as string).getTime() / 1000 <= endSec);
      }
      if (minAmount) payments = payments.filter(p => (p.amount as number) >= Number(minAmount));
      if (maxAmount) payments = payments.filter(p => (p.amount as number) <= Number(maxAmount));
      if (search) {
        const needle = search.toLowerCase();
        payments = payments.filter(p =>
          (p.id as string).toLowerCase().includes(needle) ||
          (p.transactionId as string).toLowerCase().includes(needle)
        );
      }

      res.status(200).json({ success: true, data: payments });
    } catch (error: any) {
      console.error('Error listing payments:', error);
      res.status(500).json({ success: false, error: error.message || 'Failed to list payments' });
    }
  }

  /**
   * GET /api/payments/stats
   * Aggregate stats over a bounded window of recent invoices (up to 100) --
   * an admin-facing summary, not a full historical ledger scan.
   * refundedAmount is sourced from our own refunds table.
   */
  async getPaymentStats(req: Request, res: Response): Promise<void> {
    const emptyStats = { totalAmount: 0, totalCount: 0, successfulCount: 0, failedCount: 0, refundedAmount: 0 };
    try {
      if (!req.user) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      if (!this.requireBillingReader(req, res)) return;

      const organizationId = req.user.organizationId;
      const orgResult = await pool.query(
        'SELECT stripe_customer_id FROM organizations WHERE id = $1',
        [organizationId]
      );

      if (orgResult.rows.length === 0 || !orgResult.rows[0].stripe_customer_id) {
        res.status(200).json({ success: true, data: emptyStats });
        return;
      }
      const customerId = orgResult.rows[0].stripe_customer_id;

      let invoices: Stripe.Invoice[] = [];
      try {
        invoices = await stripeService.listInvoices(customerId, 100);
      } catch (stripeError: any) {
        console.warn('Could not fetch payment stats from Stripe:', stripeError.message);
        res.status(200).json({ success: true, data: emptyStats });
        return;
      }

      const payments = invoices.map(invoice => this.mapInvoiceToPayment(invoice));
      const refundedResult = await pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM refunds WHERE organization_id = $1 AND status = 'succeeded'`,
        [organizationId]
      );

      res.status(200).json({
        success: true,
        data: {
          totalAmount: payments.reduce((sum, p) => sum + (p.amount as number), 0),
          totalCount: payments.length,
          successfulCount: payments.filter(p => p.status === 'succeeded' || p.status === 'refunded').length,
          failedCount: payments.filter(p => p.status === 'failed').length,
          refundedAmount: parseInt(refundedResult.rows[0].total, 10),
        },
      });
    } catch (error: any) {
      console.error('Error getting payment stats:', error);
      res.status(500).json({ success: false, error: error.message || 'Failed to get payment stats' });
    }
  }

  /**
   * GET /api/payments/:id
   * `:id` is a Stripe invoice id (see mapInvoiceToPayment). Ownership is
   * verified server-side (invoice.customer must match this organization's
   * stripe_customer_id) before anything is returned -- a mismatch is
   * reported as 404, identical to a truly nonexistent id, so this endpoint
   * never confirms or denies that an invoice exists for a *different*
   * organization.
   */
  async getPayment(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      if (!this.requireBillingReader(req, res)) return;

      const organizationId = req.user.organizationId;
      const invoiceId = req.params.id;

      const orgResult = await pool.query(
        'SELECT stripe_customer_id FROM organizations WHERE id = $1',
        [organizationId]
      );
      const customerId = orgResult.rows[0]?.stripe_customer_id;
      if (!customerId) {
        res.status(404).json({ success: false, error: 'Payment not found' });
        return;
      }

      let invoice: Stripe.Invoice;
      try {
        invoice = await stripeService.getInvoice(invoiceId);
      } catch {
        res.status(404).json({ success: false, error: 'Payment not found' });
        return;
      }

      const invoiceCustomerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
      if (invoiceCustomerId !== customerId) {
        res.status(404).json({ success: false, error: 'Payment not found' });
        return;
      }

      const payment = this.mapInvoiceToPayment(invoice);

      try {
        const paymentIntentId = await this.resolvePaymentIntentIdForInvoice(invoice.id as string);
        if (paymentIntentId) {
          payment.transactionId = paymentIntentId;
        }
      } catch (err) {
        // Best-effort enrichment only -- an otherwise-valid payment detail
        // lookup shouldn't fail because the transaction-id enrichment did.
        console.warn(`Could not resolve payment intent for invoice ${invoice.id}:`, err);
      }

      const refundResult = await pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS refunded FROM refunds WHERE organization_id = $1 AND stripe_invoice_id = $2 AND status = 'succeeded'`,
        [organizationId, invoice.id]
      );
      const refundedAmount = parseInt(refundResult.rows[0].refunded, 10);
      if (refundedAmount > 0 && refundedAmount >= (payment.amount as number)) {
        payment.status = 'refunded';
      }

      res.status(200).json({ success: true, data: payment });
    } catch (error: any) {
      console.error('Error getting payment:', error);
      res.status(500).json({ success: false, error: error.message || 'Failed to get payment' });
    }
  }

  /**
   * GET /api/refunds
   * List this organization's refunds from our own ledger. Owner/admin only
   * (requireBillingReader).
   */
  async listRefunds(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      if (!this.requireBillingReader(req, res)) return;

      const organizationId = req.user.organizationId;
      const query = req.query as Record<string, string | undefined>;
      const conditions: string[] = ['organization_id = $1'];
      const values: unknown[] = [organizationId];

      if (query.status) {
        conditions.push(`status = $${values.length + 1}`);
        values.push(query.status);
      }
      if (query.startDate) {
        conditions.push(`created_at >= $${values.length + 1}`);
        values.push(new Date(query.startDate));
      }
      if (query.endDate) {
        conditions.push(`created_at <= $${values.length + 1}`);
        values.push(new Date(query.endDate));
      }
      if (query.search) {
        conditions.push(`(stripe_refund_id ILIKE $${values.length + 1} OR stripe_payment_intent_id ILIKE $${values.length + 1} OR stripe_invoice_id ILIKE $${values.length + 1})`);
        values.push(`%${query.search}%`);
      }

      const result = await pool.query(
        `SELECT * FROM refunds WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT 200`,
        values
      );

      res.status(200).json({ success: true, data: result.rows.map(row => this.mapRefundRow(row)) });
    } catch (error: any) {
      console.error('Error listing refunds:', error);
      res.status(500).json({ success: false, error: error.message || 'Failed to list refunds' });
    }
  }

  /**
   * GET /api/refunds/stats
   */
  async getRefundStats(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      if (!this.requireBillingReader(req, res)) return;

      const organizationId = req.user.organizationId;
      const result = await pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS total_amount, COUNT(*) AS total_count
         FROM refunds WHERE organization_id = $1 AND status = 'succeeded'`,
        [organizationId]
      );

      res.status(200).json({
        success: true,
        data: {
          totalAmount: parseInt(result.rows[0].total_amount, 10),
          totalCount: parseInt(result.rows[0].total_count, 10),
        },
      });
    } catch (error: any) {
      console.error('Error getting refund stats:', error);
      res.status(500).json({ success: false, error: error.message || 'Failed to get refund stats' });
    }
  }

  /**
   * Deterministic outbound Stripe Idempotency-Key for a single logical
   * refund operation, so retrying an ambiguous createRefund call (e.g. our
   * process or network dropping the response after Stripe already
   * processed it) replays the original refund instead of creating a
   * second one.
   *
   * There's no client-supplied request/nonce id for this endpoint (see
   * ALLOWED_REFUND_FIELDS), so the key is derived entirely from the
   * server-resolved identity of the operation: which org, which
   * PaymentIntent/charge/invoice, which amount, which reason, and who
   * initiated it. Two genuinely different refunds normally differ on at
   * least one of these (most concretely: after a refund succeeds, the
   * remaining refundable balance -- and so the amount of any subsequent
   * refund request -- changes). `amount` here is the raw client-supplied
   * value (or the 'full' sentinel when omitted), never the resolved
   * `refundAmount` -- that value is read live off the charge and would
   * itself shift between an original attempt and a retry once the first
   * refund actually lands, which would defeat the key's stability.
   *
   * Known accepted limitation: two deliberately independent refunds with
   * the exact same explicit amount/reason against the same invoice by the
   * same admin, within the same 24h window Stripe caches idempotency keys
   * for, would collide and the second would just replay the first. There's
   * no way to distinguish that from a retry without a client-generated
   * nonce, which is out of scope for this change.
   */
  private buildRefundIdempotencyKey(params: {
    organizationId: string;
    paymentIntentId: string;
    chargeId: string;
    invoiceId: string;
    amount: number | undefined;
    reason: string | undefined;
    initiatedBy: string | undefined;
  }): string {
    const amountSpec = typeof params.amount === 'number' ? `explicit:${params.amount}` : 'full';
    const raw = [
      'refund',
      'v1',
      params.organizationId,
      params.paymentIntentId,
      params.chargeId,
      params.invoiceId,
      amountSpec,
      params.reason ?? 'none',
      params.initiatedBy ?? 'unknown',
    ].join(':');
    return `refund_${createHash('sha256').update(raw).digest('hex')}`;
  }

  /**
   * POST /api/refunds
   * Issue a real Stripe refund (full or partial). Owner/admin only (see
   * requireBillingAdmin) -- members/viewers get 403 and Stripe is never
   * called, same authorization model as cancelSubscription/changePlan/
   * createCustomerPortal above.
   *
   * The client supplies only `paymentId` (our Payment.id, i.e. a Stripe
   * invoice id), an optional `amount` (cents; omitted = full refund of
   * whatever remains refundable), and an optional `reason`. Nothing else is
   * accepted (see ALLOWED_REFUND_FIELDS), and none of these three values is
   * ever forwarded to Stripe without independent server-side resolution:
   * the invoice is fetched by id and its `customer` is checked against this
   * organization's own stripe_customer_id (a client cannot refund another
   * organization's payment by guessing/supplying its invoice id), the
   * PaymentIntent/Charge actually backing that invoice is resolved
   * server-side (never taken from the client), and the requested amount is
   * validated against that charge's real remaining refundable balance
   * before Stripe is ever called.
   */
  async issueRefund(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      if (!this.requireBillingAdmin(req, res)) return;

      const body = (req.body ?? {}) as Record<string, unknown>;
      const disallowedFields = Object.keys(body).filter(key => !ALLOWED_REFUND_FIELDS.has(key));
      if (disallowedFields.length > 0) {
        res.status(400).json({
          success: false,
          error: `Unsupported field(s): ${disallowedFields.join(', ')}. Only "paymentId", "amount", and "reason" are accepted.`,
        });
        return;
      }

      const { paymentId, amount, reason } = body;
      const organizationId = req.user.organizationId;

      if (typeof paymentId !== 'string' || paymentId.length === 0) {
        res.status(400).json({ success: false, error: 'A valid payment id is required' });
        return;
      }

      if (amount !== undefined && (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0)) {
        res.status(400).json({ success: false, error: 'Refund amount must be a positive whole number of cents' });
        return;
      }

      if (reason !== undefined && !isRefundReason(reason)) {
        res.status(400).json({ success: false, error: 'A valid refund reason is required' });
        return;
      }

      const orgResult = await pool.query(
        'SELECT stripe_customer_id FROM organizations WHERE id = $1',
        [organizationId]
      );
      const customerId = orgResult.rows[0]?.stripe_customer_id;
      if (!customerId) {
        res.status(400).json({ success: false, error: 'No Stripe customer found for this organization' });
        return;
      }

      // Resolve + validate the invoice server-side. paymentId is our own
      // Payment.id (a Stripe invoice id), never a client-supplied
      // payment_intent/charge id.
      let invoice: Stripe.Invoice;
      try {
        invoice = await stripeService.getInvoice(paymentId);
      } catch {
        res.status(404).json({ success: false, error: 'Payment not found' });
        return;
      }

      const invoiceCustomerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
      if (invoiceCustomerId !== customerId) {
        // Same "not found" as a genuinely nonexistent id -- this endpoint
        // never confirms whether an invoice id belongs to another org.
        res.status(404).json({ success: false, error: 'Payment not found' });
        return;
      }

      if (invoice.status !== 'paid') {
        res.status(400).json({ success: false, error: 'Only a paid payment can be refunded' });
        return;
      }

      const paymentIntentId = await this.resolvePaymentIntentIdForInvoice(invoice.id as string);
      if (!paymentIntentId) {
        res.status(400).json({ success: false, error: 'Unable to resolve a refundable payment for this invoice' });
        return;
      }

      const paymentIntent = await stripeService.getPaymentIntentWithCharge(paymentIntentId);
      const charge = paymentIntent.latest_charge;
      if (!charge || typeof charge === 'string') {
        res.status(400).json({ success: false, error: 'Unable to resolve a refundable charge for this invoice' });
        return;
      }

      const refundableAmount = charge.amount - charge.amount_refunded;
      if (refundableAmount <= 0) {
        res.status(400).json({ success: false, error: 'This payment has already been fully refunded' });
        return;
      }

      const refundAmount = typeof amount === 'number' ? amount : refundableAmount;
      if (refundAmount > refundableAmount) {
        res.status(400).json({
          success: false,
          error: `Refund amount exceeds the refundable balance (${refundableAmount} ${charge.currency} remaining)`,
        });
        return;
      }

      const clientReason = typeof reason === 'string' && isRefundReason(reason) ? reason : undefined;
      const stripeReason = clientReason ? toStripeRefundReason(clientReason) : undefined;

      const idempotencyKey = this.buildRefundIdempotencyKey({
        organizationId,
        paymentIntentId,
        chargeId: charge.id,
        invoiceId: invoice.id as string,
        amount: typeof amount === 'number' ? amount : undefined,
        reason: stripeReason,
        initiatedBy: req.user.userId,
      });

      const refund = await stripeService.createRefund(
        {
          payment_intent: paymentIntentId,
          amount: refundAmount,
          ...(stripeReason ? { reason: stripeReason } : {}),
          metadata: {
            organizationId,
            invoiceId: invoice.id as string,
            initiatedBy: req.user.userId,
          },
        },
        { idempotencyKey }
      );

      const row = await this.upsertRefundRecord(organizationId, refund, {
        invoiceId: invoice.id as string,
        chargeId: charge.id,
        reasonDetail: clientReason,
        initiatedBy: req.user.userId,
      });

      res.status(200).json({ success: true, data: row ? this.mapRefundRow(row) : null });
    } catch (error: any) {
      console.error('Error issuing refund:', error);
      if (error instanceof RefundOwnershipConflictError) {
        // Stripe has already issued this refund; a retry must not be invited.
        res.status(500).json({ success: false, error: REFUND_ISSUED_NOT_RECORDED_MESSAGE });
        return;
      }
      res.status(500).json({ success: false, error: error.message || 'Failed to issue refund' });
    }
  }

  /**
   * Persist a refund observed via a charge.refunded/refund.updated webhook.
   * Resolves the owning organization from the refund's own
   * metadata.organizationId first (set by issueRefund above for every
   * refund this app creates); falls back to resolving via the underlying
   * charge's Stripe customer for a refund created outside this app (e.g.
   * directly in the Stripe Dashboard). Writes through runWithOrgClient so
   * the INSERT/UPDATE against RLS-protected `refunds` carries the right
   * app.current_organization_id -- same mechanism github-webhook.routes.ts
   * uses for its own unauthenticated, non-JWT webhook path.
   *
   * Wrapped in an explicit Promise rather than a bare `await
   * runWithOrgClient(...)`: runWithOrgClient itself doesn't await the
   * callback it hands to requestContext.run, so awaiting it alone would
   * resolve before the upsert actually completes. This wrapper only
   * resolves once the upsert (or its failure) actually happens.
   */
  private async syncRefundFromWebhook(refund: any, charge: any | null, res: Response): Promise<void> {
    let organizationId: string | undefined = refund?.metadata?.organizationId;

    if (!organizationId) {
      let customerId = charge?.customer;
      if (!customerId && refund?.charge) {
        try {
          const chargeId = typeof refund.charge === 'string' ? refund.charge : refund.charge?.id;
          const fetchedCharge = await stripeService.retrieveCharge(chargeId);
          customerId = fetchedCharge.customer;
        } catch (err) {
          console.warn('Could not resolve charge for refund webhook:', err);
        }
      }
      if (customerId) {
        const resolvedCustomerId = typeof customerId === 'string' ? customerId : customerId.id;
        const organization = await stripeService.getOrganizationByCustomerId(resolvedCustomerId);
        organizationId = organization?.id;
      }
    }

    if (!organizationId) {
      console.warn(`Could not resolve organization for refund ${refund?.id} -- skipping persistence`);
      return;
    }

    const resolvedOrgId = organizationId;
    const chargeId = charge?.id ?? (typeof refund.charge === 'string' ? refund.charge : refund.charge?.id);
    const invoiceId = refund?.metadata?.invoiceId;

    await new Promise<void>((resolve, reject) => {
      runWithOrgClient(resolvedOrgId, res, async () => {
        try {
          await this.upsertRefundRecord(resolvedOrgId, refund, { chargeId, invoiceId });
          resolve();
        } catch (err) {
          reject(err);
        }
      }).catch(reject);
    });
  }

  private async handleChargeRefunded(charge: any, res: Response): Promise<void> {
    const refunds: any[] = charge?.refunds?.data ?? [];
    for (const refund of refunds) {
      await this.syncRefundFromWebhook(refund, charge, res);
    }
  }

  private async handleRefundUpdated(refund: any, res: Response): Promise<void> {
    await this.syncRefundFromWebhook(refund, null, res);
  }

  /**
   * POST /api/stripe/webhook
   * Handle Stripe webhooks
   *
   * Signature verification and the HTTP response contract for a genuinely
   * bad/missing signature are completely unchanged from before the
   * idempotency ledger existed. Everything past a *verified* event now goes
   * through claim -> dispatch -> resolve (processWebhookEventWithLedger)
   * instead of going straight into the dispatch switch -- see that method
   * for the full claim/resolve/HTTP-status contract.
   */
  async handleWebhook(req: Request, res: Response): Promise<void> {
    try {
      const signature = req.headers['stripe-signature'] as string;
      if (!signature) {
        res.status(400).json({
          success: false,
          error: 'Missing stripe-signature header',
        });
        return;
      }

      // Get raw payload - must be Buffer or string, not parsed object
      let payload: string | Buffer;
      if (Buffer.isBuffer(req.body)) {
        payload = req.body;
      } else if (typeof req.body === 'string') {
        payload = req.body;
      } else {
        console.error('❌ req.body is not Buffer or string, it is:', typeof req.body, req.body?.constructor?.name);
        res.status(400).json({
          success: false,
          error: 'Webhook body must be raw (not parsed JSON)',
        });
        return;
      }

      // Verify webhook signature with raw payload
      const event = stripeService.verifyWebhookSignature(payload, signature);

      if (!event) {
        res.status(400).json({
          success: false,
          error: 'Invalid signature',
        });
        return;
      }

      console.log(`🔔 Webhook received: ${event.type} (${event.id})`);

      await this.processWebhookEventWithLedger(event, res);
    } catch (error) {
      // Reached only for a handler-thrown business error (see
      // processWebhookEventWithLedger, which rethrows after recording the
      // failure in the ledger) or an unexpected error before the ledger was
      // even reached. Response shape/status (400) is unchanged from before
      // the ledger existed -- Stripe retries on any non-2xx.
      console.error('❌ Webhook error:', error instanceof Error ? error.message : error);
      res.status(400).json({
        success: false,
        error: error instanceof Error ? error.message : 'Webhook processing failed'
      });
    }
  }

  /**
   * Runs the existing per-event-type dispatch switch, unchanged. Never
   * touches the ledger or the HTTP response itself -- that's entirely
   * processWebhookEventWithLedger's job. An event type with no case here
   * falls through to `default:` and returns normally (no throw), which is
   * what lets processWebhookEventWithLedger mark it 'processed' exactly
   * like a handled event -- see that method's comment on unhandled events.
   */
  private async dispatchWebhookEvent(event: Stripe.Event, res: Response): Promise<void> {
    // Computed once here, not inside each handler: the Stripe Event
    // envelope's own `created` is the ordering signal for the two
    // subscription webhook handlers (see StripeService.
    // updateOrganizationSubscription's own comment for why the envelope,
    // not any field on the Subscription payload). checkout.session.completed
    // deliberately does NOT receive this -- it's treated the same as the
    // other synchronous, first-write call sites (asOf: new Date()), not as
    // an ordering-sensitive subscription-lifecycle event.
    const eventCreatedAt = new Date(event.created * 1000);

    switch (event.type) {
      case 'checkout.session.completed':
        await this.handleCheckoutSessionCompleted(event.data.object);
        break;

      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        await this.handleSubscriptionUpdated(event.data.object, eventCreatedAt);
        break;

      case 'customer.subscription.deleted':
        await this.handleSubscriptionDeleted(event.data.object, eventCreatedAt);
        break;

      case 'invoice.paid':
        await this.handleInvoicePaid(event.data.object);
        break;

      case 'invoice.payment_failed':
        await this.handleInvoicePaymentFailed(event.data.object);
        break;

      case 'charge.refunded':
        await this.handleChargeRefunded(event.data.object, res);
        break;

      case 'refund.updated':
        await this.handleRefundUpdated(event.data.object, res);
        break;

      default:
        // Intentionally not an error: this application has no business
        // logic for this event type. It still needs to reach a terminal
        // ledger state (see caller) so it doesn't read as permanently stuck
        // to an operator, and so Stripe isn't asked to keep retrying it.
        console.log('ℹ️ Unhandled event type:', event.type);
    }
  }

  /**
   * Owns the stripe_webhook_events ledger lifecycle for one verified event:
   * claim -> dispatchWebhookEvent (unchanged business logic) -> resolve.
   * See backend/src/services/stripe-webhook-ledger.service.ts for the claim/
   * resolve mechanics (session-level advisory lock, no time-based reclaim).
   *
   * Deliberately does NOT wrap dispatchWebhookEvent in the same DB
   * transaction as the claim/resolve writes: several handlers make external
   * calls (Stripe reads in checkout.session.completed/refund sync, a Resend
   * email in handleInvoicePaymentFailed), and holding a Postgres transaction
   * open across a network round-trip to a third party would tie up one of
   * this pool's 50 connections for however long that call takes -- a real
   * path to pool exhaustion this codebase doesn't currently risk anywhere
   * else. Claim and resolve are each a single short, separately-committed
   * statement instead; dispatchWebhookEvent runs in between using the
   * existing shared `pool` exactly as it always has (handlers are
   * completely unmodified by this change).
   *
   * Idempotency vs. ordering, explicitly: this ledger only ever compares a
   * stripe_event_id against itself. It cannot and does not attempt to
   * detect that a *different* event id for the same object is stale
   * relative to another -- that is what
   * organizations.latest_processed_invoice_created_at (invoice ordering,
   * via StripeService.recordPaymentFailure/recordPaymentRecovery) and
   * organizations.latest_processed_subscription_event_created_at
   * (subscription ordering, via StripeService.
   * updateOrganizationSubscription) each separately handle, unchanged by
   * this method. Event-ID idempotency and object-level ordering are
   * separate concerns solved by separate, domain-specific mechanisms; this
   * method only ever does the former.
   *
   * HTTP status contract:
   *  - 200: fresh success, intentionally-unhandled event type, exact
   *    duplicate of an already-processed event, or a genuine
   *    concurrent-in-flight duplicate. Stripe stops retrying in all four
   *    cases -- correct, since none of them require another attempt.
   *  - 400: the handler itself threw (existing, unchanged business-error
   *    behavior -- propagates out to handleWebhook's catch).
   *  - 503: this attempt could not be safely claimed or safely marked
   *    resolved for infrastructure reasons (DB unreachable, an
   *    astronomically rare advisory-lock hash collision that can't be
   *    proven safe to skip, or the resolve write itself failing after the
   *    handler already succeeded). Always retryable -- every current
   *    handler's business mutation is independently idempotent (the
   *    invoice high-water mark, the refunds ON CONFLICT upsert, and every
   *    other handler's absolute-value/no-op-if-unchanged writes), so
   *    Stripe re-delivering and this method re-running the handler is safe.
   *    This is database idempotency, not external-side-effect idempotency:
   *    a re-run can still repeat a read-only Stripe API call or (in one
   *    narrow, pre-existing, out-of-scope-for-this-change window) skip the
   *    payment-failed notification email -- see
   *    StripeService.sendPaymentFailedEmail's own comment.
   */
  private async processWebhookEventWithLedger(event: Stripe.Event, res: Response): Promise<void> {
    let client: PoolClient;
    try {
      client = await pool.connect();
    } catch (connectError) {
      console.error(`❌ Could not acquire a DB connection to process webhook ${event.id}:`, connectError instanceof Error ? connectError.message : connectError);
      res.status(503).json({ success: false, error: 'Temporarily unable to process this event; please retry' });
      return;
    }

    try {
      let claimResult;
      try {
        claimResult = await claimWebhookEvent(client, event.id, event.type);
      } catch (claimError) {
        console.error(`❌ Failed to claim webhook ${event.id}:`, claimError instanceof Error ? claimError.message : claimError);
        res.status(503).json({ success: false, error: 'Temporarily unable to process this event; please retry' });
        return;
      }

      if (claimResult.kind === 'already_processed') {
        console.log(`Webhook ${event.id} already processed -- skipping duplicate delivery`);
        res.json({ success: true, received: true, duplicate: true });
        return;
      }
      if (claimResult.kind === 'in_progress_elsewhere') {
        console.log(`Webhook ${event.id} is currently being processed by another request -- skipping`);
        res.json({ success: true, received: true, duplicate: true });
        return;
      }
      if (claimResult.kind === 'ambiguous_retry') {
        console.warn(`Webhook ${event.id} could not be safely claimed right now -- asking Stripe to retry`);
        res.status(503).json({ success: false, error: 'Temporarily unable to process this event; please retry' });
        return;
      }

      // claimResult.kind === 'claimed' from here on.
      try {
        await this.dispatchWebhookEvent(event, res);
      } catch (handlerError) {
        const message = handlerError instanceof Error ? handlerError.message : 'Unknown handler error';
        try {
          await resolveWebhookEvent(client, event.id, { success: false, errorMessage: message });
        } catch (resolveError) {
          console.error(`❌ Failed to record failure for webhook ${event.id}:`, resolveError instanceof Error ? resolveError.message : resolveError);
        }
        // Rethrow so handleWebhook's existing catch produces the same 400
        // business-error response it always has.
        throw handlerError;
      }

      try {
        await resolveWebhookEvent(client, event.id, { success: true });
      } catch (resolveError) {
        // The business mutation already committed. Deliberately do NOT
        // return 200 here: doing so would tell Stripe this event is fully
        // handled, so nothing would ever come back to durably record that
        // -- the row would stay 'processing' forever even though its
        // advisory lock has already been released. A 503 lets Stripe
        // redeliver; re-running the (already-succeeded) handler is safe for
        // the same idempotency reasons documented on this method.
        console.error(`❌ Webhook ${event.id} processed successfully but ledger resolve failed:`, resolveError instanceof Error ? resolveError.message : resolveError);
        res.status(503).json({ success: false, error: 'Processed but failed to record completion; please retry' });
        return;
      }

      console.log(`✅ Webhook ${event.id} processed successfully`);
      res.json({ success: true, received: true });
    } finally {
      client.release();
    }
  }
  // Webhook event handlers

  /**
   * Whether a Stripe subscription belongs to this organization: it is under
   * the organization's own Stripe customer, and, when it carries the
   * organizationId metadata our Checkout sets, that metadata names this
   * organization. Checked before any subscription change; the subscription
   * id itself is then the identity of the write
   * (StripeService.updateOrganizationSubscription's `identity`).
   */
  private subscriptionBelongsTo(
    organizationId: string,
    organizationCustomerId: string | null,
    subscription: any
  ): boolean {
    if (!organizationCustomerId) return false;
    if (stripeIdOf(subscription?.customer) !== organizationCustomerId) return false;
    const metadataOrganizationId = subscription?.metadata?.organizationId;
    if (metadataOrganizationId !== undefined && metadataOrganizationId !== null && metadataOrganizationId !== organizationId) {
      return false;
    }
    return true;
  }

  /**
   * The free trial's consumption, for a subscription already verified as the
   * organization's own (subscriptionBelongsTo). When Stripe shows a trial on
   * it (trial_start), the organization's one trial is claimed
   * (StripeService.claimTrial) -- whether or not this event's write is then
   * applied, so a trial canceled before it was ever recorded still counts.
   * Never consumed otherwise: a checkout that never produced a subscription
   * leaves trial_used_at untouched.
   *
   * A second subscription with a trial, for an organization whose trial was
   * already claimed by another subscription, is canceled at once while it is
   * still trialing (nothing has been charged, so nothing is refunded) and
   * logged with the organization id only; the caller then stops (returns
   * 'duplicate_canceled'). One that is no longer trialing is left alone for
   * manual review. `allowCancel` is false for a deletion event.
   */
  private async claimTrialFor(
    organizationId: string,
    customerId: string,
    subscription: any,
    tier: string,
    allowCancel: boolean
  ): Promise<'none' | 'claimed' | 'this_subscription' | 'duplicate_canceled' | 'duplicate_left'> {
    if (!hasTrial(subscription) || typeof subscription?.id !== 'string') return 'none';
    const outcome = await stripeService.claimTrial(organizationId, customerId, subscription.id);
    if (outcome === 'claimed') {
      await trackFunnelEventOnce({ organizationId, eventName: 'trial_started', properties: { tier } });
      return 'claimed';
    }
    if (outcome === 'this_subscription') return 'this_subscription';
    if (outcome === 'not_found') return 'none';

    // Another subscription already used this organization's trial.
    if (!allowCancel || isTerminalSubscriptionStatus(subscription.status)) return 'duplicate_left';
    // Only a subscription verified as this organization's own is canceled:
    // under its Stripe customer (checked by the caller, subscriptionBelongsTo)
    // AND naming it in the organizationId metadata our Checkout sets. One
    // without that metadata (e.g. created in the Stripe Dashboard for a sales
    // pilot) is logged for review, never canceled.
    if (subscription?.metadata?.organizationId !== organizationId) {
      console.error(`[Billing] Organization ${organizationId} had already used its free trial; another subscription with a trial does not carry this organization's checkout metadata and needs manual review in Stripe (not canceled automatically).`);
      return 'duplicate_left';
    }
    if (subscription.status !== 'trialing') {
      console.error(`[Billing] Organization ${organizationId} had already used its free trial; another subscription with a trial is past its trial and needs manual review in Stripe (not canceled automatically).`);
      return 'duplicate_left';
    }
    const canceled = await stripeService.cancelSubscription(subscription.id, {
      idempotencyKey: `cancel-duplicate-trial-${subscription.id}`,
    });
    // If this duplicate had been recorded (only possible once the first
    // trial subscription ended), the organization follows the cancellation
    // now, not when the deletion event arrives.
    await stripeService.updateOrganizationSubscription(organizationId, {
      status: canceled.status,
      tier: 'free',
      cancelAtPeriodEnd: false,
    }, { asOf: new Date() }, { subscriptionId: subscription.id, match: 'canonical' });
    forgetSubscription(subscription.id);
    console.error(`[Billing] Organization ${organizationId} had already used its free trial; a second trialing subscription was canceled automatically (nothing was charged).`);
    return 'duplicate_canceled';
  }

  /**
   * Funnel: a trial subscription that became 'active' converted. Both events
   * are recorded once per organization (trackFunnelEventOnce), so webhook
   * retries and every later renewal are no-ops. subscription_activated keeps
   * meaning "became paying": for a trial it is recorded here, not at the
   * trial's start.
   */
  private async trackTrialConversion(organizationId: string, subscription: any, tier: string): Promise<void> {
    if (subscription?.status !== 'active' || !hasTrial(subscription) || tier === 'free') return;
    const { rows } = await pool.query('SELECT trial_subscription_id FROM organizations WHERE id = $1', [organizationId]);
    if (rows[0]?.trial_subscription_id !== subscription.id) return;
    await trackFunnelEventOnce({ organizationId, eventName: 'trial_converted', properties: { tier } });
    await trackFunnelEventOnce({ organizationId, eventName: 'subscription_activated', properties: { tier } });
  }

  private async handleCheckoutSessionCompleted(session: any): Promise<void> {
    try {
      const organizationId = session.metadata?.organizationId;
      if (!organizationId) {
        console.warn('⚠️ No organizationId in session metadata');
        return;
      }

      console.log(`💳 Checkout completed for organization ${organizationId}`);

      const subscriptionId = stripeIdOf(session.subscription);
      if (!subscriptionId) {
        console.warn('⚠️ No subscription ID in checkout session');
        return;
      }

      const orgResult = await pool.query(
        'SELECT stripe_customer_id, subscription_tier, subscription_status FROM organizations WHERE id = $1',
        [organizationId]
      );
      if (orgResult.rows.length === 0) {
        console.warn(`⚠️ checkout.session.completed names organization ${organizationId}, which does not exist -- not applied`);
        return;
      }
      const organization = orgResult.rows[0];

      // Get full subscription details to extract price ID and tier
      const subscription = await stripeService.getSubscription(subscriptionId);

      // The session and its subscription must both be under this
      // organization's own customer; anything else is never applied.
      if (
        stripeIdOf(session.customer) !== organization.stripe_customer_id ||
        !this.subscriptionBelongsTo(organizationId, organization.stripe_customer_id, subscription)
      ) {
        console.error(`[Billing] A completed checkout for organization ${organizationId} is not under its Stripe customer; it was not applied.`);
        return;
      }

      // A terminal subscription (a late redelivery after cancellation) can
      // never write a paid tier.
      const tier = stripeService.tierForSubscription(subscription);
      const terminal = isTerminalSubscriptionStatus(subscription.status);

      console.log(`🎯 Detected tier: ${tier}`);

      // The free trial is consumed now that Stripe shows it on this
      // organization's own subscription; a second trial is canceled.
      const trialClaim = await this.claimTrialFor(organizationId, organization.stripe_customer_id, subscription, tier, true);
      if (trialClaim === 'duplicate_canceled') {
        if (typeof session.id === 'string') {
          await clearCheckoutReservationForSession(organizationId, session.id);
        }
        return;
      }

      // Snapshot pre-update state so the funnel emit below can tell a
      // genuine free/non-paying -> paid transition apart from a redelivered
      // checkout.session.completed webhook for a checkout already applied
      // (which would find the org already sitting on this tier).
      const wasNonPaying =
        organization.subscription_tier === 'free' ||
        organization.subscription_status === 'free';

      // Update organization with subscription details. asOf: new Date() --
      // treated as a synchronous, first-write establishment of this org's
      // subscription state (same as cancelSubscription/changePlan/
      // resumeSubscription below), not threaded from the enclosing
      // checkout.session.completed event -- see StripeService.
      // updateOrganizationSubscription's comment. Identity: this
      // subscription becomes the organization's only if it records none, or
      // only a terminal one; a billable recorded subscription is never
      // overwritten.
      const { applied } = await stripeService.updateOrganizationSubscription(organizationId, {
        subscriptionId: subscriptionId,
        status: subscription.status,
        tier,
        ...periodOf(subscription),
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        trialEnd: snapshotOf(subscription).trialEnd,
      }, { asOf: new Date() }, {
        subscriptionId,
        match: terminal ? 'canonical' : 'adoptable',
        customerId: organization.stripe_customer_id,
      });

      // The session is finished either way: its reservation is released.
      if (typeof session.id === 'string') {
        await clearCheckoutReservationForSession(organizationId, session.id);
      }

      if (!applied) {
        const current = await pool.query(
          'SELECT stripe_subscription_id, subscription_status FROM organizations WHERE id = $1',
          [organizationId]
        );
        const row = current.rows[0];
        if (row?.stripe_subscription_id && row.stripe_subscription_id !== subscriptionId && !isTerminalSubscriptionStatus(row.subscription_status)) {
          // BS-Q2: never overwrite, never refund or cancel automatically.
          console.error(`[Billing] A checkout completed for organization ${organizationId}, which already has a billable subscription. The new subscription was NOT recorded and needs manual review in Stripe (no automatic refund or cancellation).`);
        } else {
          console.log(`ℹ️ checkout.session.completed for organization ${organizationId} not applied (stale, or not this organization's subscription)`);
        }
        return;
      }

      console.log(`✅ Organization ${organizationId} updated to ${tier} tier`);
      rememberSubscription(subscription);

      // Funnel: only a genuine free/non-paying -> paid transition counts --
      // never a renewal (renewals never fire checkout.session.completed at
      // all; they go through invoice.paid/customer.subscription.updated),
      // never a plan change on an already-paying org (that path doesn't use
      // Checkout), and never a redelivered webhook for a checkout already
      // applied (caught by the pre-update snapshot above). Also guarded by
      // trackFunnelEventOnce as a second, independent safeguard against
      // webhook redelivery racing the snapshot check itself.
      // A trialing subscription is not paying yet: its activation is
      // recorded at conversion (trackTrialConversion).
      if (wasNonPaying && tier !== 'free' && subscription.status !== 'trialing') {
        await trackFunnelEventOnce({
          organizationId,
          eventName: 'subscription_activated',
          properties: { tier },
        });
      }
      await this.trackTrialConversion(organizationId, subscription, tier);
    } catch (error) {
      console.error('❌ Error handling checkout session completed:', error);
      throw error;
    }
  }

  private async handleSubscriptionUpdated(subscription: any, eventCreatedAt: Date): Promise<void> {
    try {
      const customerId = stripeIdOf(subscription.customer);
      if (!customerId) {
        console.warn('⚠️ customer.subscription event has no customer -- not applied');
        return;
      }

      const organization = await stripeService.getOrganizationByCustomerId(customerId);

      if (!organization) {
        console.error('❌ Organization not found for a customer.subscription event\'s customer');
        return;
      }

      console.log(`🏢 Found organization: ${organization.id} (${organization.name})`);

      if (!this.subscriptionBelongsTo(organization.id, organization.stripe_customer_id, subscription)) {
        console.error(`[Billing] A customer.subscription event for organization ${organization.id} names another organization; it was not applied.`);
        return;
      }

      // Get tier from price ID -- EXCEPT when the subscription itself has
      // reached a terminal state. Stripe fires customer.subscription.updated
      // for the status transition to 'canceled' (in addition to, and not
      // necessarily after, customer.subscription.deleted for the same
      // cancellation -- Stripe does not guarantee relative ordering between
      // them), and 'incomplete_expired' subscriptions never had a
      // successful payment to begin with. In both cases `items` still
      // references the old/never-paid price, so resolving tier from price
      // alone would resurrect paid entitlement -- overriding a synchronous
      // cancellation (StripeController.cancelSubscription) or
      // handleSubscriptionDeleted that already correctly downgraded this
      // organization to 'free'. This intentionally does NOT include
      // 'past_due'/'unpaid': those retain their paid tier by design during
      // the payment-failure grace period (see subscription.middleware.ts's
      // isOrgRestricted) -- access is restricted there via
      // billing_lifecycle_state, never by rewriting subscription_tier.
      //
      // This status-content check catches a stale event whose OWN payload
      // says canceled/incomplete_expired, but it cannot catch a stale event
      // whose payload still says active/past_due/etc. from before a
      // cancellation that has since happened elsewhere (the P1 this
      // eventCreatedAt ordering guard closes, below) -- content and
      // staleness are orthogonal checks, both needed.
      const tier = stripeService.tierForSubscription(subscription);
      const terminal = isTerminalSubscriptionStatus(subscription.status);

      console.log(`🎯 Detected tier: ${tier}`);
      console.log(`📊 Subscription status: ${subscription.status}`);

      if ((await this.claimTrialFor(organization.id, organization.stripe_customer_id, subscription, tier, true)) === 'duplicate_canceled') {
        return;
      }

      // asOf: eventCreatedAt, strict (no allowTie) -- a stale delivery of
      // this same event redelivered later can never re-win a tie against
      // whatever it (or something newer) already set. See
      // StripeService.updateOrganizationSubscription's comment for the full
      // ordering contract. Identity: a terminal event only ever lands on the
      // organization's own subscription; a live one may also adopt a new
      // subscription when the organization records none or only a terminal
      // one. A second subscription never overwrites a billable one.
      const { applied } = await stripeService.updateOrganizationSubscription(organization.id, {
        subscriptionId: subscription.id,
        status: subscription.status,
        tier,
        ...periodOf(subscription),
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        trialEnd: snapshotOf(subscription).trialEnd,
      }, { asOf: eventCreatedAt }, {
        subscriptionId: subscription.id,
        match: terminal ? 'canonical' : 'adoptable',
      });

      if (!applied) {
        console.log(`ℹ️ customer.subscription.updated for organization ${organization.id} (event ${eventCreatedAt.toISOString()}) not applied: stale, or not the organization's own subscription`);
        return;
      }

      console.log(`✅ Updated subscription for organization ${organization.id} to ${tier} tier`);
      rememberSubscription(subscription);
      await this.trackTrialConversion(organization.id, subscription, tier);
    } catch (error) {
      console.error('❌ Error handling subscription update:', error);
      throw error;
    }
  }

  private async handleSubscriptionDeleted(subscription: any, eventCreatedAt: Date): Promise<void> {
    const customerId = stripeIdOf(subscription.customer);
    const organization = customerId ? await stripeService.getOrganizationByCustomerId(customerId) : null;

    if (!organization) {
      console.error('Organization not found for a customer.subscription.deleted event\'s customer');
      return;
    }

    if (!this.subscriptionBelongsTo(organization.id, organization.stripe_customer_id, subscription)) {
      console.error(`[Billing] A customer.subscription.deleted event for organization ${organization.id} names another organization; it was not applied.`);
      return;
    }

    // A trial canceled before it was ever recorded still uses up the
    // organization's trial.
    await this.claimTrialFor(organization.id, organization.stripe_customer_id, subscription, 'free', false);

    // Downgrade to free tier. asOf: eventCreatedAt, allowTie: true --
    // deletion is authoritative/terminal and wins an equal-timestamp tie
    // against a customer.subscription.updated fired from the same
    // cancellation (Stripe Event.created has one-second resolution, so
    // this is the expected common case, not a rare edge case -- see
    // StripeService.updateOrganizationSubscription's comment). A truly
    // stale .deleted (older than an event already applied -- e.g. this
    // organization has since resubscribed) is still correctly rejected.
    // Identity 'canonical': only the deletion of the organization's own
    // recorded subscription downgrades it -- never a duplicate's or an old
    // one's.
    const { applied } = await stripeService.updateOrganizationSubscription(organization.id, {
      subscriptionId: undefined,
      status: 'canceled',
      tier: 'free',
      cancelAtPeriodEnd: false,
    }, { asOf: eventCreatedAt, allowTie: true }, { subscriptionId: subscription.id, match: 'canonical' });

    if (!applied) {
      console.log(`ℹ️ customer.subscription.deleted for organization ${organization.id} (event ${eventCreatedAt.toISOString()}) not applied: stale, or not the organization's own subscription`);
      return;
    }
    forgetSubscription(subscription.id);

    // Cancellation is authoritative over any in-flight payment-failure
    // episode: a canceled/deleted subscription has no grace period to
    // enforce (there's nothing paid left to restrict), and leaving a stale
    // grace_period/restricted state around would only confuse a future
    // resubscribe. recordPaymentRecovery is a no-op if the org was already
    // 'healthy'. Gated behind `applied` -- if this deletion was itself
    // stale (rejected above), a newer subscription's own state (e.g. an
    // active resubscription's payment-failure episode) must not be
    // touched by it.
    await stripeService.recordPaymentRecovery(organization.id);

    console.log(`Subscription deleted for organization ${organization.id}, downgraded to free`);
  }

  /**
   * Whether an invoice event may change this organization's payment
   * lifecycle: an invoice of a subscription that is not the organization's
   * recorded one (a duplicate, or an old subscription) never starts or ends
   * its grace period. An invoice with no subscription, or one for an
   * organization that records none or only a terminal one, is accepted as
   * before.
   */
  private invoiceBelongsToRecordedSubscription(organization: any, invoice: any): boolean {
    const invoiceSubscriptionId =
      stripeIdOf(invoice?.parent?.subscription_details?.subscription) ?? stripeIdOf(invoice?.subscription);
    if (!invoiceSubscriptionId) return true;
    if (!organization.stripe_subscription_id) return true;
    if (organization.stripe_subscription_id === invoiceSubscriptionId) return true;
    return isTerminalSubscriptionStatus(organization.subscription_status);
  }

  /**
   * Extracts a usable Invoice.created (Unix seconds -> Date) from a webhook
   * payload, or null if it's missing/malformed. Stripe's own type defines
   * this field as always present and non-null, but webhook payloads are
   * untrusted input from the network -- this is the same defensive posture
   * already applied to invoice.customer below, not a new pattern.
   */
  private extractInvoiceCreatedAt(invoice: any): Date | null {
    return typeof invoice?.created === 'number' ? new Date(invoice.created * 1000) : null;
  }

  /**
   * invoice.paid -- the recovery half of the payment-failure lifecycle (see
   * handleInvoicePaymentFailed below for the failure half). Deliberately
   * touches ONLY billing_lifecycle_state/payment_failed_at/
   * grace_period_ends_at/latest_processed_invoice_created_at -- never
   * subscription_tier/subscription_status, which remain exclusively owned
   * by handleSubscriptionUpdated/handleCheckoutSessionCompleted/
   * handleSubscriptionDeleted above, so this handler can't regress
   * entitlement-sync behavior. Runs on every paid invoice (not just ones
   * that follow a failure) -- recordPaymentRecovery is a no-op when the org
   * was already 'healthy', which is the common case.
   *
   * Passes this invoice's own created time through to recordPaymentRecovery
   * so a stale, out-of-order invoice.paid for an invoice OLDER than one
   * already processed (Stripe does not guarantee webhook delivery order)
   * can never clear a genuinely current, still-unresolved failure -- see
   * that method's comment for the full mechanism.
   */
  private async handleInvoicePaid(invoice: any): Promise<void> {
    const customerId = invoice.customer;
    if (!customerId) {
      console.warn('invoice.paid has no customer -- skipping');
      return;
    }

    const invoiceCreatedAt = this.extractInvoiceCreatedAt(invoice);
    if (!invoiceCreatedAt) {
      console.warn('invoice.paid has no usable created timestamp -- skipping');
      return;
    }

    const organization = await stripeService.getOrganizationByCustomerId(
      typeof customerId === 'string' ? customerId : customerId.id
    );
    if (!organization) {
      // Diagnostic context only -- never mutates any organization when the
      // invoice can't be safely mapped to one.
      console.warn('invoice.paid: no organization found for its customer');
      return;
    }

    if (!this.invoiceBelongsToRecordedSubscription(organization, invoice)) {
      console.warn(`invoice.paid for organization ${organization.id} is for a subscription that is not its recorded one -- not applied`);
      return;
    }

    const { wasRecovery, wasStale } = await stripeService.recordPaymentRecovery(organization.id, invoiceCreatedAt);
    if (wasStale) {
      console.log(`invoice.paid for organization ${organization.id} predates a payment event already processed -- ignoring (out-of-order delivery)`);
      return;
    }
    if (wasRecovery) {
      console.log(`Payment recovered for organization ${organization.id} -- grace period cleared`);
    }
  }

  /**
   * invoice.payment_failed -- the failure half of the payment-failure
   * lifecycle. Resolves the organization from Stripe's own invoice.customer
   * (never a client-supplied id), records the failure idempotently and
   * order-safely (see StripeService.recordPaymentFailure for why repeated/
   * duplicate/out-of-order delivery can't extend the grace deadline or
   * reopen a resolved episode), and sends the notification for a still-open
   * episode whenever one hasn't been *confirmed delivered* yet -- not
   * merely whenever this is the event that started the episode. This is
   * the fix for a real reliability gap: the DB-state transition
   * (healthy -> grace_period) and the notification's delivery outcome are
   * two independently-failing steps, and gating the email purely on "was
   * this the transition event" meant any failure in the notification path
   * after that transition committed (a crash, a transient DB error, Resend
   * being down) silently and permanently lost the notification -- no later
   * redelivery of this or any other event for the same episode could ever
   * recover it, because that flag can only be true once. `notificationPending`
   * (organizations.payment_failed_notification_sent_at IS NULL while the
   * episode is still 'grace_period') has no such one-shot limitation: any
   * later invoice.payment_failed for the same still-open episode -- a
   * genuine webhook retry, a ledger reclaim after a crash, or Stripe's own
   * next dunning-retry event -- will attempt the notification again if and
   * only if it was never confirmed sent, and will never resend once it
   * has been. Deliberately does not touch subscription_tier or
   * subscription_status -- the organization keeps its paid tier during
   * grace; enforcement is handled separately by subscription.middleware.ts
   * reading billing_lifecycle_state/grace_period_ends_at. The DB-state
   * transition above already committed by the time notificationPending is
   * even checked, so entitlement correctness never depends on whether the
   * code below succeeds -- Resend's availability is not part of
   * entitlement correctness.
   */
  private async handleInvoicePaymentFailed(invoice: any): Promise<void> {
    const customerId = invoice.customer;
    if (!customerId) {
      console.warn('invoice.payment_failed has no customer -- skipping');
      return;
    }

    const invoiceCreatedAt = this.extractInvoiceCreatedAt(invoice);
    if (!invoiceCreatedAt) {
      console.warn('invoice.payment_failed has no usable created timestamp -- skipping');
      return;
    }

    const organization = await stripeService.getOrganizationByCustomerId(
      typeof customerId === 'string' ? customerId : customerId.id
    );
    if (!organization) {
      console.warn('invoice.payment_failed: no organization found for its customer -- not mutating any organization');
      return;
    }

    if (!this.invoiceBelongsToRecordedSubscription(organization, invoice)) {
      console.warn(`invoice.payment_failed for organization ${organization.id} is for a subscription that is not its recorded one -- not applied`);
      return;
    }

    // The first charge after a free trial has no grace period and no email of
    // ours (Stripe's failed-payment email covers it): while the recorded
    // subscription is still 'trialing', its failed invoice is that charge
    // (StripeService.recordFirstChargeFailure). Otherwise the ordinary path
    // below, unchanged; it can never open a grace period once this has ended
    // access, because it starts one only from 'healthy'.
    const invoiceSubscriptionId =
      stripeIdOf(invoice?.parent?.subscription_details?.subscription) ?? stripeIdOf(invoice?.subscription);
    if (invoiceSubscriptionId && await stripeService.recordFirstChargeFailure(organization.id, invoiceSubscriptionId, invoiceCreatedAt)) {
      console.log(`The first charge after the free trial failed for organization ${organization.id}: paid access ended, no grace period`);
      return;
    }

    const { wasStale, row, notificationPending } = await stripeService.recordPaymentFailure(organization.id, invoiceCreatedAt);
    if (wasStale) {
      console.log(`invoice.payment_failed for organization ${organization.id} is not newer than a payment event already processed -- ignoring (out-of-order delivery, or a late attempt of an invoice already paid)`);
      return;
    }
    if (!row.gracePeriodEndsAt) {
      // Defensive: billing_lifecycle_state isn't 'grace_period' at all
      // (e.g. it was already recovered by a race with invoice.paid) --
      // nothing to notify about.
      console.log(`Payment failure recorded for organization ${organization.id} but no grace deadline is set -- skipping notification`);
      return;
    }
    if (!notificationPending) {
      // Either this exact episode was already confirmed-notified, or (the
      // defensive branch above already excluded "no episode at all").
      console.log(`Payment failure already recorded and notified for organization ${organization.id} -- no change`);
      return;
    }

    console.log(`Payment failed for organization ${organization.id} -- grace period ends ${row.gracePeriodEndsAt.toISOString()}; attempting notification`);
    const sent = await stripeService.sendPaymentFailedEmail(organization.id, row.gracePeriodEndsAt);
    if (sent) {
      await stripeService.markPaymentFailedNotificationSent(organization.id);
    } else {
      console.warn(`Payment-failure notification for organization ${organization.id} did not confirm delivery -- will retry on the next invoice.payment_failed delivery for this episode`);
    }
  }
}

export const stripeController = new StripeController();
