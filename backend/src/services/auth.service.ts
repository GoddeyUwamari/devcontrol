/**
 * Authentication Service
 * Handles user authentication, JWT tokens, and password management
 */

import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { Pool, PoolClient } from 'pg';
import { pool } from '../config/database';
import { encryptionService } from './encryption.service';
import { emailService } from './email.service';
import { TIER_LIMITS, entitlementFields } from '../middleware/subscription.middleware';
import { trackFunnelEventOnce } from './analyticsEvents';
import { getActiveMembershipRole } from './organization-authorization';
import { seedNewWorkspaceDefaults } from '../repositories/new-workspace-defaults.repository';
import { notifySignupAlert } from './founder-alerts.service';
import type { SignupAttribution } from '../utils/signup-attribution';

const BCRYPT_ROUNDS = 10;
const ACCESS_TOKEN_EXPIRY = '7d'; // 7 days
const REFRESH_TOKEN_EXPIRY = '30d'; // 30 days
const REFRESH_TOKEN_EXPIRY_SECONDS = 30 * 24 * 60 * 60;
// Absolute session lifetime, from sessions.created_at (login). Refreshing
// never extends a session past this; the user must sign in again.
const SESSION_MAX_LIFETIME_DAYS = 30;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MINUTES = 30;
// Single message for every refresh rejection after token verification, so a
// caller can't distinguish a revoked session from a lost membership.
export const SESSION_REVOKED_MESSAGE = 'Session not found or has been revoked';

// register() rejections whose message is meant for the person signing up. The
// controller returns exactly these and nothing else; any other failure (a database
// error, an exhausted workspace-name retry) is reported generically.
export const REGISTER_INVALID_EMAIL_MESSAGE = 'Invalid email format';
export const REGISTER_WEAK_PASSWORD_MESSAGE = 'Password must be at least 8 characters long';
export const REGISTER_EMAIL_TAKEN_MESSAGE = 'Email already registered';

// The UNIQUE constraints on organizations.name and organizations.slug
// (database/migrations-admin/004_add_multi_tenancy.sql, PostgreSQL default names).
// A unique violation is matched by constraint name, never by message text.
export const ORGANIZATION_NAME_UNIQUE_CONSTRAINT = 'organizations_name_key';
export const ORGANIZATION_SLUG_UNIQUE_CONSTRAINT = 'organizations_slug_key';
// The UNIQUE constraint on users.email (same migration, PostgreSQL default name).
// A violation means a concurrent signup committed the same email after the
// pre-check: register() reports it as REGISTER_EMAIL_TAKEN_MESSAGE.
export const USERS_EMAIL_UNIQUE_CONSTRAINT = 'users_email_key';
// Insert attempts for a signup workspace before giving up. Each attempt picks the
// lowest name and slug that no committed row holds, so a retry is only needed when
// a concurrent signup takes the same value between the pick and the insert.
export const MAX_WORKSPACE_INSERT_ATTEMPTS = 10;

const UNIQUE_VIOLATION = '23505';

/** Thrown when every workspace insert attempt hit a name or slug unique violation. */
export class WorkspaceAllocationError extends Error {
  constructor() {
    super('Could not allocate a unique workspace name and slug');
    this.name = 'WorkspaceAllocationError';
  }
}

function uniqueViolationConstraint(error: unknown): string | null {
  const e = error as { code?: unknown; constraint?: unknown } | null;
  if (e && e.code === UNIQUE_VIOLATION && typeof e.constraint === 'string') {
    return e.constraint;
  }
  return null;
}

/**
 * The lowest free value of `column`: `base` itself, else `base<separator>N` for
 * N = firstSuffix, firstSuffix + 1, ... A value is taken if any organizations row holds
 * it (soft-deleted rows included: the UNIQUE constraint covers them) or if it is in
 * `alsoTaken` (values this signup already lost a race for).
 */
async function lowestFreeOrganizationValue(
  client: PoolClient,
  column: 'name' | 'slug',
  base: string,
  separator: string,
  firstSuffix: number,
  alsoTaken: ReadonlySet<string>
): Promise<string> {
  const prefix = `${base}${separator}`;
  // `column` is one of two fixed literals; the values are parameters. left() instead
  // of LIKE so `%` and `_` in a name or email are never wildcards.
  const { rows } = await client.query(
    `SELECT ${column} AS value FROM organizations
      WHERE ${column} = $1 OR left(${column}, char_length($2)) = $2`,
    [base, prefix]
  );
  const taken = new Set<string>(alsoTaken);
  for (const row of rows) taken.add(row.value);

  if (!taken.has(base)) return base;
  for (let n = firstSuffix; ; n++) {
    const candidate = `${prefix}${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Inserts the signup workspace on `client`, inside the caller's transaction. Only the
 * internal, UNIQUE `name` gets a suffix; `display_name` is always `baseName`. The
 * database constraint is the authority: each attempt runs under a SAVEPOINT, and a
 * unique violation on the name or slug constraint rolls back to it and retries with
 * the next free value, at most MAX_WORKSPACE_INSERT_ATTEMPTS times. Any other error
 * is rethrown untouched (the transaction is then aborted and the caller rolls back).
 */
async function insertSignupWorkspace(
  client: PoolClient,
  input: { baseName: string; baseSlug: string; description: string }
) {
  const lostNames = new Set<string>();
  const lostSlugs = new Set<string>();

  for (let attempt = 1; attempt <= MAX_WORKSPACE_INSERT_ATTEMPTS; attempt++) {
    const name = await lowestFreeOrganizationValue(client, 'name', input.baseName, ' ', 2, lostNames);
    const slug = await lowestFreeOrganizationValue(client, 'slug', input.baseSlug, '-', 1, lostSlugs);

    await client.query('SAVEPOINT signup_workspace_insert');
    try {
      const orgResult = await client.query(
        `INSERT INTO organizations (
          name,
          slug,
          display_name,
          description,
          subscription_tier,
          max_services,
          max_users,
          max_deployments_per_month
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id, name, slug, display_name, subscription_tier, billing_lifecycle_state, grace_period_ends_at,
                  stripe_subscription_id, subscription_status, created_at`,
        [
          name,
          slug,
          input.baseName,
          input.description,
          'free',
          TIER_LIMITS.free.maxServices,
          TIER_LIMITS.free.maxUsers,
          TIER_LIMITS.free.maxDeploymentsPerMonth,
        ]
      );
      await client.query('RELEASE SAVEPOINT signup_workspace_insert');
      return orgResult.rows[0];
    } catch (error) {
      const constraint = uniqueViolationConstraint(error);
      if (constraint !== ORGANIZATION_NAME_UNIQUE_CONSTRAINT && constraint !== ORGANIZATION_SLUG_UNIQUE_CONSTRAINT) {
        throw error;
      }
      await client.query('ROLLBACK TO SAVEPOINT signup_workspace_insert');
      if (constraint === ORGANIZATION_NAME_UNIQUE_CONSTRAINT) lostNames.add(name);
      else lostSlugs.add(slug);
    }
  }

  throw new WorkspaceAllocationError();
}

interface User {
  id: string;
  email: string;
  password_hash: string;
  full_name: string;
  avatar_url: string | null;
  is_active: boolean;
  is_email_verified: boolean;
  failed_login_attempts: number;
  locked_until: Date | null;
}

interface OrganizationMembership {
  organization_id: string;
  role: string;
  organization_slug: string;
  organization_name: string;
  organization_display_name: string | null;
  organization_subscription_tier: string;
  organization_billing_lifecycle_state: string | null;
  organization_grace_period_ends_at: Date | null;
  organization_stripe_subscription_id: string | null;
  organization_subscription_status: string | null;
}

interface JWTPayload {
  userId: string;
  email: string;
  organizationId: string;
  role: string;
  type: 'access' | 'refresh';
}

export class AuthService {
  private jwtSecret: string;

  constructor() {
    this.jwtSecret = process.env.JWT_SECRET || 'your-secret-key-change-this';

    if (!process.env.JWT_SECRET) {
      console.warn('⚠️  WARNING: JWT_SECRET not set. Using default key. This is insecure!');
    }
  }

  /**
   * Register a new user
   */
  async register(data: {
    email: string;
    password: string;
    fullName: string;
    /** Already checked by parseSignupAttribution; absent for a signup without a campaign. */
    attribution?: SignupAttribution;
  }): Promise<{
    accessToken: string;
    refreshToken: string;
    user: any;
    organization: any;
    message: string;
  }> {
    const { email, password, fullName, attribution } = data;

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      throw new Error(REGISTER_INVALID_EMAIL_MESSAGE);
    }

    // Validate password strength
    if (password.length < 8) {
      throw new Error(REGISTER_WEAK_PASSWORD_MESSAGE);
    }

    // Check if user already exists
    const existingUser = await pool.query(
      'SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL',
      [email.toLowerCase()]
    );

    if (existingUser.rows.length > 0) {
      throw new Error(REGISTER_EMAIL_TAKEN_MESSAGE);
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    // Generate email verification token
    const verificationToken = encryptionService.generateToken();
    const verificationExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    // Generate organization slug from email (e.g., "john-workspace" from "john@example.com")
    // and the workspace name from the full name. Both are UNIQUE in the database, so a
    // taken value gets the lowest free suffix: "<slug>-1", "<slug>-2", ... and
    // "<name> 2", "<name> 3", ... (see insertSignupWorkspace below).
    const emailUsername = email.split('@')[0].toLowerCase();
    const baseSlug = `${emailUsername}-workspace`;
    const baseOrganizationName = `${fullName}'s Workspace`;

    // Start transaction - all operations must succeed together
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Create user
      const userResult = await client.query(
        `INSERT INTO users (
          email,
          password_hash,
          full_name,
          email_verification_token,
          email_verification_expires_at
        ) VALUES ($1, $2, $3, $4, $5)
        RETURNING id, email, full_name, is_email_verified, created_at`,
        [email.toLowerCase(), passwordHash, fullName, verificationToken, verificationExpiry]
      ).catch((error: unknown) => {
        // Only a unique violation on users_email_key (matched by constraint name) is
        // the same conflict as the pre-check above; every other error is rethrown as is.
        if (uniqueViolationConstraint(error) === USERS_EMAIL_UNIQUE_CONSTRAINT) {
          throw new Error(REGISTER_EMAIL_TAKEN_MESSAGE);
        }
        throw error;
      });

      const user = userResult.rows[0];

      // Create organization for the user
      // Initial limits come from TIER_LIMITS.free (the single authoritative
      // plan-definition source) -- never hard-code Free-tier values here.
      const organization = await insertSignupWorkspace(client, {
        baseName: baseOrganizationName,
        baseSlug,
        description: `Personal workspace for ${fullName}`,
      });

      // Create organization membership (make user the owner)
      await client.query(
        `INSERT INTO organization_memberships (
          organization_id,
          user_id,
          role,
          joined_at
        ) VALUES ($1, $2, $3, NOW())`,
        [organization.id, user.id, 'owner']
      );

      // New-workspace defaults (multi-region PR-2): on this client, inside this transaction,
      // for the workspace just inserted. Inert while the platform default is off; a failure is
      // contained and logged, and never fails the signup. The response does not change.
      await seedNewWorkspaceDefaults(client, organization.id, '[Signup]');

      // Commit transaction
      await client.query('COMMIT');

      // Funnel: only after the registration transaction has durably
      // committed -- never on a rolled-back/partial signup (a thrown error
      // above hits the catch/ROLLBACK below and never reaches this line).
      // Uses its own connection (see analyticsEvents.ts) rather than
      // `client`, which is released back to the pool right after this
      // function returns regardless of what happens below.
      await trackFunnelEventOnce({
        organizationId: organization.id,
        userId: user.id,
        eventName: 'signup_completed',
        properties: { tier: organization.subscription_tier, ...attribution },
      });

      // Generate tokens for immediate login
      const accessToken = this.generateAccessToken({
        userId: user.id,
        email: user.email,
        organizationId: organization.id,
        role: 'owner',
      });

      const refreshToken = this.generateRefreshToken({
        userId: user.id,
        email: user.email,
        organizationId: organization.id,
        role: 'owner',
      });

      // Store session
      await this.createSession(
        user.id,
        organization.id,
        accessToken,
        refreshToken
      );

      // Runs after COMMIT, so a delivery failure can never roll back or fail
      // the registration that already succeeded -- emailService itself never
      // throws (see EmailService.send), it only logs and returns false.
      await emailService.sendVerificationEmail({
        to: email,
        fullName,
        verificationToken,
      });
      console.log(`✅ Created organization ${organization.id}`);

      // Founder alert (growth PR-A): after COMMIT, fire-and-forget. Started on
      // a later microtask so even a synchronous throw becomes a rejection
      // that is swallowed here; never awaited, so this registration's
      // response, status and timing never depend on it.
      Promise.resolve()
        .then(() =>
          notifySignupAlert({
            organizationId: organization.id,
            workspaceName: organization.name,
            email: user.email,
            plan: organization.subscription_tier,
            emailVerified: user.is_email_verified === true,
            signedUpAt: organization.created_at,
            attribution,
          })
        )
        .catch(() => undefined);

      return {
        accessToken,
        refreshToken,
        user: {
          id: user.id,
          email: user.email,
          fullName: user.full_name,
          avatarUrl: user.avatar_url,
          isEmailVerified: user.is_email_verified,
          createdAt: user.created_at,
        },
        organization: {
          id: organization.id,
          name: organization.name,
          slug: organization.slug,
          displayName: organization.display_name,
          subscriptionTier: organization.subscription_tier,
          ...entitlementFields(organization),
          createdAt: organization.created_at,
          role: 'owner',
        },
        message: 'User registered successfully. Your personal workspace has been created. Please check your email to verify your account.',
      };
    } catch (error) {
      // Rollback transaction on error
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Login user with email and password
   */
  async login(
    email: string,
    password: string,
    ipAddress?: string
  ): Promise<{
    accessToken: string;
    refreshToken: string;
    user: any;
    organization: any;
  }> {
    // Find user
    const userResult = await pool.query<User>(
      `SELECT id, email, password_hash, full_name, avatar_url, is_active,
              is_email_verified, failed_login_attempts, locked_until
       FROM users
       WHERE email = $1 AND deleted_at IS NULL`,
      [email.toLowerCase()]
    );

    if (userResult.rows.length === 0) {
      throw new Error('Invalid email or password');
    }

    const user = userResult.rows[0];

    // Check if account is locked
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      const minutesLeft = Math.ceil(
        (new Date(user.locked_until).getTime() - Date.now()) / (60 * 1000)
      );
      throw new Error(
        `Account is locked due to too many failed login attempts. Try again in ${minutesLeft} minutes.`
      );
    }

    // Check if account is active
    if (!user.is_active) {
      throw new Error('Account is deactivated. Please contact support.');
    }

    // Verify password
    const isPasswordValid = await bcrypt.compare(password, user.password_hash);

    if (!isPasswordValid) {
      // Increment failed attempts
      const newFailedAttempts = user.failed_login_attempts + 1;
      let lockedUntil = null;

      if (newFailedAttempts >= MAX_FAILED_ATTEMPTS) {
        lockedUntil = new Date(Date.now() + LOCK_DURATION_MINUTES * 60 * 1000);
      }

      await pool.query(
        `UPDATE users
         SET failed_login_attempts = $1, locked_until = $2
         WHERE id = $3`,
        [newFailedAttempts, lockedUntil, user.id]
      );

      throw new Error('Invalid email or password');
    }

    // Get user's organizations
    const orgsResult = await pool.query<OrganizationMembership>(
      `SELECT om.organization_id, om.role, o.slug as organization_slug, o.name as organization_name,
              o.display_name as organization_display_name, o.subscription_tier as organization_subscription_tier,
              o.billing_lifecycle_state as organization_billing_lifecycle_state,
              o.grace_period_ends_at as organization_grace_period_ends_at,
              o.stripe_subscription_id as organization_stripe_subscription_id,
              o.subscription_status as organization_subscription_status
       FROM organization_memberships om
       JOIN organizations o ON om.organization_id = o.id
       WHERE om.user_id = $1 AND om.is_active = true AND o.is_active = true AND o.deleted_at IS NULL
       ORDER BY om.created_at ASC
       LIMIT 1`,
      [user.id]
    );

    if (orgsResult.rows.length === 0) {
      throw new Error('User is not a member of any organization. Please contact support.');
    }

    const primaryOrg = orgsResult.rows[0];

    // Reset failed attempts and record the sign-in. previous_login_at takes
    // the old last_login_at (the right-hand side reads the row before this
    // UPDATE), so /me can show the sign-in before this one.
    await pool.query(
      `UPDATE users
       SET failed_login_attempts = 0,
           locked_until = NULL,
           previous_login_at = last_login_at,
           last_login_at = NOW(),
           last_login_ip = $1
       WHERE id = $2`,
      [ipAddress, user.id]
    );

    // Generate tokens
    const accessToken = this.generateAccessToken({
      userId: user.id,
      email: user.email,
      organizationId: primaryOrg.organization_id,
      role: primaryOrg.role,
    });

    const refreshToken = this.generateRefreshToken({
      userId: user.id,
      email: user.email,
      organizationId: primaryOrg.organization_id,
      role: primaryOrg.role,
    });

    // Store session
    await this.createSession(
      user.id,
      primaryOrg.organization_id,
      accessToken,
      refreshToken,
      ipAddress
    );

    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        avatarUrl: user.avatar_url,
        isEmailVerified: user.is_email_verified,
      },
      organization: {
        id: primaryOrg.organization_id,
        slug: primaryOrg.organization_slug,
        name: primaryOrg.organization_name,
        displayName: primaryOrg.organization_display_name,
        subscriptionTier: primaryOrg.organization_subscription_tier,
        ...entitlementFields({
          id: primaryOrg.organization_id,
          subscription_tier: primaryOrg.organization_subscription_tier,
          billing_lifecycle_state: primaryOrg.organization_billing_lifecycle_state,
          grace_period_ends_at: primaryOrg.organization_grace_period_ends_at,
          stripe_subscription_id: primaryOrg.organization_stripe_subscription_id,
          subscription_status: primaryOrg.organization_subscription_status,
        }),
        role: primaryOrg.role,
      },
    };
  }

  /**
   * Generate access token (JWT)
   */
  private generateAccessToken(payload: Omit<JWTPayload, 'type'>): string {
    return jwt.sign(
      {
        ...payload,
        type: 'access',
      },
      this.jwtSecret,
      {
        expiresIn: ACCESS_TOKEN_EXPIRY,
        // Unique per token: otherwise two tokens with the same claims issued
        // in the same second are identical and share a session hash.
        jwtid: randomUUID(),
      }
    );
  }

  /**
   * Generate refresh token (JWT)
   */
  private generateRefreshToken(
    payload: Omit<JWTPayload, 'type'>,
    expiresInSeconds?: number
  ): string {
    return jwt.sign(
      {
        ...payload,
        type: 'refresh',
      },
      this.jwtSecret,
      {
        expiresIn: expiresInSeconds ?? REFRESH_TOKEN_EXPIRY,
        // Unique per token: otherwise two tokens with the same claims issued
        // in the same second are identical and share a session hash.
        jwtid: randomUUID(),
      }
    );
  }

  /**
   * Generate a token pair for an authenticated user (used by SAML and other SSO flows)
   */
  async generateTokenPair(payload: {
    userId: string;
    email: string;
    organizationId: string;
    role: string;
  }): Promise<{ accessToken: string; refreshToken: string }> {
    const accessToken = this.generateAccessToken(payload);
    const refreshToken = this.generateRefreshToken(payload);
    await this.createSession(payload.userId, payload.organizationId, accessToken, refreshToken);
    return { accessToken, refreshToken };
  }

  /**
   * Verify JWT token
   */
  verifyToken(token: string): JWTPayload {
    try {
      const decoded = jwt.verify(token, this.jwtSecret) as JWTPayload;
      return decoded;
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) {
        throw new Error('Token has expired');
      } else if (error instanceof jwt.JsonWebTokenError) {
        throw new Error('Invalid token');
      }
      throw new Error('Token verification failed');
    }
  }

  /**
   * Create session record
   */
  private async createSession(
    userId: string,
    organizationId: string,
    accessToken: string,
    refreshToken: string,
    ipAddress?: string,
    userAgent?: string
  ): Promise<void> {
    const accessTokenHash = encryptionService.hash(accessToken);
    const refreshTokenHash = encryptionService.hash(refreshToken);

    const accessTokenDecoded = jwt.decode(accessToken) as any;
    const refreshTokenDecoded = jwt.decode(refreshToken) as any;

    await pool.query(
      `INSERT INTO sessions (
        user_id,
        organization_id,
        access_token_hash,
        refresh_token_hash,
        access_token_expires_at,
        refresh_token_expires_at,
        ip_address,
        user_agent
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        userId,
        organizationId,
        accessTokenHash,
        refreshTokenHash,
        new Date(accessTokenDecoded.exp * 1000),
        new Date(refreshTokenDecoded.exp * 1000),
        ipAddress,
        userAgent,
      ]
    );
  }

  /**
   * Refresh access token using refresh token
   *
   * The refresh token only locates a session. Who the session belongs to
   * comes from the stored session row, and what it may do comes from the
   * caller's current membership -- role/email claims in the presented token
   * are never copied forward. A session whose user or membership is no
   * longer valid is revoked, not merely refused. Refreshing never extends a
   * session beyond SESSION_MAX_LIFETIME_DAYS from when it was created.
   */
  async refreshAccessToken(refreshToken: string): Promise<{
    accessToken: string;
    refreshToken: string;
  }> {
    // Verify refresh token
    const decoded = this.verifyToken(refreshToken);

    if (decoded.type !== 'refresh') {
      throw new Error('Invalid token type');
    }

    // Check if session is still active
    const refreshTokenHash = encryptionService.hash(refreshToken);
    const sessionResult = await pool.query(
      `SELECT id, user_id, organization_id,
              created_at + make_interval(days => $2) AS session_expires_at
       FROM sessions
       WHERE refresh_token_hash = $1
         AND is_active = true
         AND revoked_at IS NULL
         AND refresh_token_expires_at > NOW()
         AND created_at > NOW() - make_interval(days => $2)`,
      [refreshTokenHash, SESSION_MAX_LIFETIME_DAYS]
    );

    if (sessionResult.rows.length === 0) {
      throw new Error(SESSION_REVOKED_MESSAGE);
    }

    const session = sessionResult.rows[0];

    // The new refresh token may not outlive the session's absolute lifetime.
    const secondsLeftInSession = Math.floor(
      (new Date(session.session_expires_at).getTime() - Date.now()) / 1000
    );
    if (secondsLeftInSession <= 0) {
      throw new Error(SESSION_REVOKED_MESSAGE);
    }
    const refreshExpiresInSeconds = Math.min(REFRESH_TOKEN_EXPIRY_SECONDS, secondsLeftInSession);

    if (session.user_id !== decoded.userId || session.organization_id !== decoded.organizationId) {
      await this.revokeSession(session.id);
      throw new Error(SESSION_REVOKED_MESSAGE);
    }

    const authorization = await this.getSessionAuthorization(session.user_id, session.organization_id);
    if (!authorization) {
      await this.revokeSession(session.id);
      throw new Error(SESSION_REVOKED_MESSAGE);
    }

    const payload = {
      userId: session.user_id as string,
      email: authorization.email,
      organizationId: session.organization_id as string,
      role: authorization.role,
    };

    // Generate new tokens
    const newAccessToken = this.generateAccessToken(payload);
    const newRefreshToken = this.generateRefreshToken(payload, refreshExpiresInSeconds);
    const newRefreshTokenExp = (jwt.decode(newRefreshToken) as { exp: number }).exp;

    // Update session. Conditional on the presented token still being the
    // session's current one, so a refresh token can be exchanged only once.
    const newAccessTokenHash = encryptionService.hash(newAccessToken);
    const newRefreshTokenHash = encryptionService.hash(newRefreshToken);

    const updateResult = await pool.query(
      `UPDATE sessions
       SET access_token_hash = $1,
           refresh_token_hash = $2,
           access_token_expires_at = $3,
           refresh_token_expires_at = $4,
           last_used_at = NOW()
       WHERE id = $5
         AND refresh_token_hash = $6
         AND is_active = true
         AND revoked_at IS NULL`,
      [
        newAccessTokenHash,
        newRefreshTokenHash,
        new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        new Date(newRefreshTokenExp * 1000),
        session.id,
        refreshTokenHash,
      ]
    );

    if (updateResult.rowCount === 0) {
      throw new Error(SESSION_REVOKED_MESSAGE);
    }

    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
    };
  }

  /**
   * Current authorization for a session's user in its organization, or null
   * if the session may no longer be used: the membership must be active and
   * accepted and the user active (getActiveMembershipRole), and the
   * organization must still be active.
   */
  private async getSessionAuthorization(
    userId: string,
    organizationId: string
  ): Promise<{ email: string; role: string } | null> {
    const role = await getActiveMembershipRole(pool, organizationId, userId);
    if (!role) {
      return null;
    }

    const result = await pool.query(
      `SELECT u.email
       FROM users u
       JOIN organizations o ON o.id = $2
       WHERE u.id = $1
         AND o.is_active = true
         AND o.deleted_at IS NULL`,
      [userId, organizationId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return { email: result.rows[0].email, role };
  }

  /**
   * Revoke a single session.
   */
  private async revokeSession(sessionId: string): Promise<void> {
    await pool.query(
      `UPDATE sessions
       SET is_active = false, revoked_at = NOW()
       WHERE id = $1`,
      [sessionId]
    );
  }

  /**
   * Logout user (revoke session)
   */
  async logout(accessToken: string): Promise<void> {
    const tokenHash = encryptionService.hash(accessToken);

    await pool.query(
      `UPDATE sessions
       SET is_active = false, revoked_at = NOW()
       WHERE access_token_hash = $1`,
      [tokenHash]
    );
  }

  /**
   * Change password
   */
  async changePassword(
    userId: string,
    oldPassword: string,
    newPassword: string
  ): Promise<void> {
    // Validate new password
    if (newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters long');
    }

    // Get current password hash
    const result = await pool.query(
      'SELECT password_hash FROM users WHERE id = $1 AND deleted_at IS NULL',
      [userId]
    );

    if (result.rows.length === 0) {
      throw new Error('User not found');
    }

    // Verify old password
    const isValid = await bcrypt.compare(oldPassword, result.rows[0].password_hash);

    if (!isValid) {
      throw new Error('Current password is incorrect');
    }

    // Hash new password
    const newPasswordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);

    // Update password
    await pool.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [newPasswordHash, userId]
    );

    // Revoke all sessions (force re-login)
    await pool.query(
      'UPDATE sessions SET is_active = false, revoked_at = NOW() WHERE user_id = $1',
      [userId]
    );
  }

  /**
   * Request password reset
   */
  async requestPasswordReset(email: string): Promise<string> {
    const result = await pool.query(
      'SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL',
      [email.toLowerCase()]
    );

    if (result.rows.length === 0) {
      // Don't reveal if email exists or not (security best practice)
      return 'If the email exists, a password reset link has been sent.';
    }

    const userId = result.rows[0].id;
    const resetToken = encryptionService.generateToken();
    const resetExpiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await pool.query(
      `UPDATE users
       SET password_reset_token = $1,
           password_reset_expires_at = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [resetToken, resetExpiry, userId]
    );

    // emailService.sendPasswordResetEmail never throws and its result is
    // intentionally not inspected here -- the response below must be
    // identical whether the account exists, doesn't exist, or the email
    // provider fails, to preserve the account-enumeration-safe contract.
    await emailService.sendPasswordResetEmail({
      to: email,
      resetToken,
    });

    return 'If the email exists, a password reset link has been sent.';
  }

  /**
   * Reset password using token
   */
  async resetPassword(token: string, newPassword: string): Promise<void> {
    if (newPassword.length < 8) {
      throw new Error('Password must be at least 8 characters long');
    }

    const result = await pool.query(
      `SELECT id FROM users
       WHERE password_reset_token = $1
         AND password_reset_expires_at > NOW()
         AND deleted_at IS NULL`,
      [token]
    );

    if (result.rows.length === 0) {
      throw new Error('Invalid or expired reset token');
    }

    const userId = result.rows[0].id;
    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);

    await pool.query(
      `UPDATE users
       SET password_hash = $1,
           password_reset_token = NULL,
           password_reset_expires_at = NULL,
           updated_at = NOW()
       WHERE id = $2`,
      [passwordHash, userId]
    );

    // Revoke all sessions
    await pool.query(
      'UPDATE sessions SET is_active = false, revoked_at = NOW() WHERE user_id = $1',
      [userId]
    );
  }

  /**
   * Verify email using token
   */
  async verifyEmail(token: string): Promise<void> {
    const result = await pool.query(
      `SELECT id FROM users
       WHERE email_verification_token = $1
         AND email_verification_expires_at > NOW()
         AND deleted_at IS NULL`,
      [token]
    );

    if (result.rows.length === 0) {
      throw new Error('Invalid or expired verification token');
    }

    await pool.query(
      `UPDATE users
       SET is_email_verified = true,
           email_verification_token = NULL,
           email_verification_expires_at = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [result.rows[0].id]
    );
  }

  /**
   * Get current user info
   */
  async getCurrentUser(userId: string): Promise<any> {
    const result = await pool.query(
      `SELECT id, email, full_name, avatar_url, is_email_verified, created_at, last_login_at, previous_login_at
       FROM users
       WHERE id = $1 AND deleted_at IS NULL`,
      [userId]
    );

    if (result.rows.length === 0) {
      throw new Error('User not found');
    }

    const user = result.rows[0];

    // Get organizations
    const orgsResult = await pool.query(
      `SELECT o.id, o.name, o.slug, o.display_name, o.subscription_tier,
              o.billing_lifecycle_state, o.grace_period_ends_at,
              o.stripe_subscription_id, o.subscription_status, om.role
       FROM organization_memberships om
       JOIN organizations o ON om.organization_id = o.id
       WHERE om.user_id = $1 AND om.is_active = true AND o.is_active = true AND o.deleted_at IS NULL
       ORDER BY om.created_at ASC`,
      [userId]
    );

    return {
      id: user.id,
      email: user.email,
      fullName: user.full_name,
      avatarUrl: user.avatar_url,
      isEmailVerified: user.is_email_verified,
      createdAt: user.created_at,
      lastLoginAt: user.last_login_at,
      // The sign-in before the current one; null until a second sign-in.
      previousLoginAt: user.previous_login_at ?? null,
      organizations: orgsResult.rows.map((org) => ({
        id: org.id,
        name: org.name,
        slug: org.slug,
        displayName: org.display_name,
        subscriptionTier: org.subscription_tier,
        ...entitlementFields(org),
        role: org.role,
      })),
    };
  }
}

// Export singleton instance
export const authService = new AuthService();
