/**
 * Rate Limiter Middleware
 * Implements tiered rate limiting based on subscription level
 */

import rateLimit, { MemoryStore } from 'express-rate-limit';
import { NextFunction, Request, RequestHandler, Response } from 'express';
import { pool } from '../config/database';
import { WORKSPACE_CREATIONS_PER_DAY } from '../config/workspace-limits';
import { SubscriptionTier, getOrganizationTier as getEffectiveTier } from './subscription.middleware';
import { presentedUnsubscribeToken, verifyUnsubscribeToken } from '../services/unsubscribe-token';
import { GITHUB_APP_WEBHOOK_PATH } from './body-parsing';

// Extend Express Request type to include user data
declare global {
  namespace Express {
    interface Request {
      user?: {
        userId: string;
        email: string;
        organizationId: string;
        role: string;
      };
      organizationId?: string;
    }
  }
}

/**
 * Get rate limit based on subscription tier
 * Different tiers get different request limits per hour
 */
function getRateLimitByTier(tier: string): number {
  const limits: Record<string, number> = {
    free: 500,        // 500 req/hour
    starter: 2000,    // 2,000 req/hour
    pro: 5000,        // 5,000 req/hour
    enterprise: 20000 // 20,000 req/hour
  };
  return limits[tier] || limits.free;
}

/**
 * The organization's effective tier (subscription.middleware
 * getOrganizationTier: the plan the gates enforce, lowered by a billing hold
 * or a terminal subscription), cached for CACHE_TTL to avoid a lookup per
 * request. Never the stored tier.
 */
const tierCache = new Map<string, { tier: SubscriptionTier; timestamp: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function getOrganizationTier(organizationId: string): Promise<SubscriptionTier> {
  // Check cache first
  const cached = tierCache.get(organizationId);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.tier;
  }

  try {
    // 'free' if the organization is not found.
    const tier = await getEffectiveTier(organizationId, pool);

    // Update cache
    tierCache.set(organizationId, { tier, timestamp: Date.now() });

    return tier;
  } catch (error) {
    console.error('Error fetching organization tier for rate limiting:', error);
    return 'free'; // Fail safe to free tier
  }
}

/**
 * Main API rate limiter
 * Applies different limits based on user's subscription tier
 */
export const apiRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour window

  // Dynamic limit based on user's subscription tier
  max: async (req: Request) => {
    const user = req.user;
    if (!user || !user.organizationId) {
      return 500; // Unauthenticated requests get free tier limit
    }

    // Fetch organization's subscription tier from database
    const tier = await getOrganizationTier(user.organizationId);
    const limit = getRateLimitByTier(tier);

    // Store tier in request for use in handler
    (req as any).rateLimitTier = tier;

    return limit;
  },

  // Standard headers (RateLimit-* instead of X-RateLimit-*)
  standardHeaders: true,
  legacyHeaders: false,

  // Key generator - rate limit by organization ID for fair limiting across team members
  keyGenerator: (req: Request) => {
    const user = req.user;
    if (user?.organizationId) {
      return `org:${user.organizationId}`;
    }
    // Return undefined to use default IP handler (IPv6 safe)
    return undefined as any;
  },

  // Custom error handler
  handler: async (req: Request, res: Response) => {
    const user = req.user;
    let tier: SubscriptionTier = 'free';

    // Try to get tier from request (set in max function) or fetch it
    if ((req as any).rateLimitTier) {
      tier = (req as any).rateLimitTier;
    } else if (user?.organizationId) {
      tier = await getOrganizationTier(user.organizationId);
    }

    const limit = getRateLimitByTier(tier);

    res.status(429).json({
      success: false,
      error: `Rate limit exceeded. Your ${tier} plan allows ${limit} requests per hour.`,
      code: 'RATE_LIMIT_EXCEEDED',
      details: {
        tier,
        limit,
        window: '1 hour',
        message: `You have exceeded the rate limit for your ${tier} subscription tier.`,
      },
      upgrade: tier !== 'enterprise' ? {
        message: `Upgrade to increase your rate limit to ${tier === 'free' ? '2,000' : tier === 'starter' ? '5,000' : '20,000'} requests per hour.`,
        url: '/pricing',
      } : undefined,
      retry_after: 3600, // seconds until window resets
    });
  },

  // Skip rate limiting for certain conditions
  skip: (req: Request) => {
    // Skip rate limiting in development (optional)
    if (process.env.NODE_ENV === 'development' && process.env.SKIP_RATE_LIMIT === 'true') {
      return true;
    }
    return false;
  },
});

/**
 * Stricter rate limiter for expensive operations like AWS resource discovery
 * Limits to 10 discoveries per hour regardless of tier
 */
export const discoveryRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour window
  max: 10, // Max 10 discoveries per hour

  standardHeaders: true,
  legacyHeaders: false,

  keyGenerator: (req: Request) => {
    const user = req.user;
    if (user?.organizationId) {
      return `org:${user.organizationId}`;
    }
    // Return undefined to use default IP handler (IPv6 safe)
    return undefined as any;
  },

  handler: (req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Discovery rate limit reached. AWS resource discovery is limited to 10 requests per hour to prevent excessive API usage and costs.',
      retry_after: 3600,
    });
  },
});

/**
 * Rate limiter for the manual AWS cost sync
 * A sync whose result is not already cached makes a billed Cost Explorer
 * call, so it is limited per organization, not per IP.
 * In-memory: per backend process.
 */
export const costSyncRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour window
  max: 10,

  standardHeaders: true,
  legacyHeaders: false,

  keyGenerator: (req: Request) => `cost-sync:${req.user?.organizationId ?? 'unauthenticated'}`,

  handler: (req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'AWS cost sync rate limit reached. Maximum 10 syncs per hour per organization.',
      retry_after: 3600,
    });
  },
});

/**
 * Rate limiter for authentication endpoints (login, register)
 * Prevents brute force attacks
 */
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // 20 attempts per 15 minutes (increased for dev comfort)

  standardHeaders: true,
  legacyHeaders: false,

  // No keyGenerator - uses default IP handler (IPv6 safe)

  handler: (req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Too many authentication attempts. Please try again in 15 minutes.',
      retry_after: 900, // 15 minutes in seconds
    });
  },

  // Skip rate limiting in development if SKIP_RATE_LIMIT is enabled
  skip: (req: Request) => {
    if (process.env.NODE_ENV === 'development' && process.env.SKIP_RATE_LIMIT === 'true') {
      return true;
    }
    return false;
  },
});

/**
 * Rate limiter for remediation execute endpoint
 * Max 10 AWS executions per hour per org to prevent runaway automation
 */
export const remediationExecuteRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,

  standardHeaders: true,
  legacyHeaders: false,

  handler: (req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Remediation execution rate limit reached. Maximum 10 executions per hour per organization.',
      retry_after: 3600,
    });
  },
});

/**
 * Approving a remediation, or checking one, reads the customer's AWS account
 * several times, so both are limited together, per organization, not per IP.
 * In-memory: per backend process.
 */
export const remediationCheckRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 60,

  standardHeaders: true,
  legacyHeaders: false,

  keyGenerator: (req: Request) => `remediation-check:${req.user?.organizationId ?? 'unauthenticated'}`,

  handler: (_req: Request, res: Response) => {
    res.status(429).json({ success: false, error: 'Too many remediation checks in the last hour. Try again later.', retry_after: 3600 });
  },
});

/**
 * Rate limiter for the manual weekly summary trigger
 * Each call sends a real email to the organization's owner (and runs Cost
 * Explorer and model calls), so it is limited per organization, not per IP.
 * In-memory: per backend process.
 */
export const weeklySummaryTriggerRateLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, // 24 hours
  max: 2,

  standardHeaders: true,
  legacyHeaders: false,

  keyGenerator: (req: Request) => `weekly-summary:${req.user?.organizationId ?? 'unauthenticated'}`,

  handler: (req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Weekly summary trigger limit reached. Maximum 2 manual sends per 24 hours per organization.',
      retry_after: 86400,
    });
  },
});

const workspaceCreationStore = new MemoryStore();
const workspaceCreationKey = (req: Request): string => `workspace-create:${req.user?.userId ?? 'unauthenticated'}`;

/**
 * Gives a failed attempt back once its error response finishes, so a taken
 * slug or the owned-workspace cap does not use up the day's allowance. The
 * exception: an attempt whose client disconnects before the response finishes
 * stays counted, even if it failed. Not the library's skipFailedRequests, which
 * also gives an attempt back when the client disconnects early -- and the
 * workspace is still created then.
 */
function refundRefusedWorkspaceCreation(req: Request, res: Response, next: NextFunction): void {
  res.once('finish', () => {
    if (res.statusCode >= 400) void workspaceCreationStore.decrement(workspaceCreationKey(req));
  });
  next();
}

/**
 * Limiter for creating workspaces (L8, ruling F9): WORKSPACE_CREATIONS_PER_DAY
 * per user, in the 24 hours from their first one. For POST /api/organizations
 * only, after authenticate. It bounds create-and-delete cycling, which the
 * owned-workspace cap (organization.service.ts) does not see.
 *
 * In-memory: per backend process. This is weaker than the cap, which counts
 * database rows: every restart or deploy resets it, and processes do not share
 * it, so with N processes a user can get up to N times the allowance. Do not
 * treat it as a durable limit.
 */
export const workspaceCreationRateLimiter: RequestHandler[] = [
  refundRefusedWorkspaceCreation,
  rateLimit({
    windowMs: 24 * 60 * 60 * 1000, // 24 hours
    max: WORKSPACE_CREATIONS_PER_DAY,
    store: workspaceCreationStore,

    standardHeaders: true,
    legacyHeaders: false,

    keyGenerator: workspaceCreationKey,

    handler: (req: Request, res: Response) => {
      res.status(429).json({
        success: false,
        // Founder-approved text (L8, ruling P1, 2026-12-28).
        error: "You've reached today's limit for creating workspaces. Please try again later.",
        retry_after: 86400,
      });
    },
  }),
];

const UNSUBSCRIBE_PATH = '/api/user/preferences/unsubscribe';

/**
 * The GitHub App webhook, with or without a trailing slash (Express routes
 * both to the handler): exempt from standardRateLimiter, limited by
 * githubAppWebhookRateLimiter.
 */
export function isGitHubAppWebhookRequest(req: Request): boolean {
  const path = req.originalUrl.split('?')[0];
  return req.method === 'POST' && (path === GITHUB_APP_WEBHOOK_PATH || path === `${GITHUB_APP_WEBHOOK_PATH}/`);
}

/**
 * Flood guard for the GitHub App webhook (d8a-build.md D8-N4): 3,000
 * requests per minute per IP, before the signature check. GitHub delivers
 * every customer's events from shared IPs, and does not redeliver a failed
 * delivery by itself, so the general limiter must never answer it with 429.
 * In-memory: per backend process.
 */
export const githubAppWebhookRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req: Request, res: Response) => {
    res.status(429).json({ received: false, error: 'rate_limited' });
  },
});

/** GET or POST on exactly the public weekly summary unsubscribe endpoint. */
function isUnsubscribeRequest(req: Request): boolean {
  return (req.method === 'GET' || req.method === 'POST') && req.originalUrl.split('?')[0] === UNSUBSCRIBE_PATH;
}

const signedUnsubscribeUserIds = new WeakMap<Request, string | null>();

/** The verified user id when the request carries a valid signed token, else null (verified once per request). */
function signedUnsubscribeUserId(req: Request): string | null {
  if (!signedUnsubscribeUserIds.has(req)) {
    const verified = verifyUnsubscribeToken(presentedUnsubscribeToken(req).token, 'weekly-summary');
    signedUnsubscribeUserIds.set(req, verified.kind === 'signed' ? verified.userId : null);
  }
  return signedUnsubscribeUserIds.get(req) ?? null;
}

function skipUnsubscribeRateLimit(): boolean {
  return process.env.NODE_ENV === 'development' && process.env.SKIP_RATE_LIMIT === 'true';
}

function unsubscribeLimitHandler(req: Request, res: Response) {
  res.status(429).type('text/plain').send('Too many unsubscribe requests. Please try again in 15 minutes.');
}

/**
 * Rate limiters for the public weekly summary unsubscribe endpoint, which is
 * exempt from standardRateLimiter. Every request passes exactly one of them:
 *
 * unsubscribeSignedUserRateLimiter -- requests with a valid signed token,
 * keyed by the verified user id, never by IP: mail providers send RFC 8058
 * one-click POSTs for many recipients from shared IPs, so neither other
 * users' traffic nor failed attempts from that IP may block a real one.
 * GET, confirm POST and one-click POST share the per-user budget.
 *
 * unsubscribeRateLimiter -- everything else, keyed by IP: invalid or expired
 * tokens, and legacy base64(userId) tokens (forgeable until the cutoff),
 * successful or not.
 *
 * In-memory: per backend process.
 */
export const unsubscribeSignedUserRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 signed-token requests per 15 minutes per user

  standardHeaders: true,
  legacyHeaders: false,

  keyGenerator: (req: Request) => `unsubscribe-user:${signedUnsubscribeUserId(req)}`,

  skip: (req: Request) => skipUnsubscribeRateLimit() || signedUnsubscribeUserId(req) === null,

  handler: unsubscribeLimitHandler,
});

export const unsubscribeRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30, // 30 unsigned or invalid requests per 15 minutes per IP

  standardHeaders: true,
  legacyHeaders: false,

  // No keyGenerator - uses default IP handler (IPv6 safe)

  skip: (req: Request) => skipUnsubscribeRateLimit() || signedUnsubscribeUserId(req) !== null,

  handler: unsubscribeLimitHandler,
});

/**
 * Rate limiter for SAML SSO initiation
 * Prevents abuse of the IdP redirect endpoint
 */
export const samlInitiateRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 SSO initiations per 15 minutes per IP

  standardHeaders: true,
  legacyHeaders: false,

  handler: (req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Too many SSO requests. Please try again in 15 minutes.',
      retry_after: 900,
    });
  },
});

/**
 * Moderate rate limiter for general API endpoints
 * More lenient than discovery but still protective
 */
export const standardRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 300, // 300 requests per minute

  standardHeaders: true,
  legacyHeaders: false,

  // No keyGenerator - uses default IP handler (IPv6 safe)

  skip: (req: Request) => {
    if (
      process.env.NODE_ENV === 'development' ||
      req.ip === '127.0.0.1' ||
      req.ip === '::1'
    ) {
      return true;
    }
    // Limited by githubAppWebhookRateLimiter instead (D8-N4).
    if (isGitHubAppWebhookRequest(req)) return true;
    // Limited by unsubscribeRateLimiter instead, which never blocks a valid
    // signed token and sends that route's no-store/noindex/no-referrer headers.
    return isUnsubscribeRequest(req);
  },

  handler: (req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Rate limit exceeded. Please slow down your requests.',
      retry_after: 60,
    });
  },
});