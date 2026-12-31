/**
 * Founder alerts (growth PR-A): one email to the founder when a workspace
 * signs up and when a workspace connects AWS, sent through the existing Resend
 * EmailService with templates/founder-alert-email.html.
 *
 * Recipient: SIGNUP_ALERT_EMAIL_TO, read at call time. Unset or blank: nothing
 * is sent and nothing is logged. No address is written in this repository.
 *
 * Never in the way of the request that triggered it:
 *   - Call sites start it fire-and-forget after the work is durable (the
 *     signup COMMIT, the successful aws_accounts INSERT) and never await it,
 *     so the response does not wait for it and cannot be changed by it.
 *   - The whole operation (database lookups, template rendering, the Resend
 *     request) is bounded by FOUNDER_ALERT_TIMEOUT_MS. At the deadline the
 *     Resend request is aborted (its AbortSignal reaches fetch) and the
 *     promise settles as 'timeout'. A database lookup still in flight then is
 *     not cancelled: it is no longer waited for, and its connection goes back
 *     to the pool when the query ends.
 *   - notifySignupAlert / notifyAwsConnectedAlert never reject.
 *
 * Exactly one log line per attempted alert, and only this one:
 *   [FounderAlert] sent|failed|timeout kind=signup|connect org=<uuid> [err=<ErrorName>]
 * A send that settles after its timeout writes nothing more. No address, name,
 * workspace or provider message is ever logged.
 *
 * The email carries the customer's full address in its body only (founder
 * decision F3), and the workspace's campaign attribution as the visitor's
 * browser reported it. The subject is fixed text. Never an AWS account ID, role ARN,
 * External ID, token or secret: none of them is read here.
 */
import { pool } from '../config/database';
import { emailService, type FounderAlertDelivery } from './email.service';
import { attributionFromEventProperties, type SignupAttribution } from '../utils/signup-attribution';
import { workspaceTagSql } from '../config/aws-account-scope';

export const FOUNDER_ALERT_TIMEOUT_MS = 5000;
export const FOUNDER_ALERT_RECIPIENT_ENV = 'SIGNUP_ALERT_EMAIL_TO';
export const SIGNUP_ALERT_SUBJECT = 'New DevControl signup';
export const CONNECT_ALERT_SUBJECT = 'DevControl: AWS connected';
export const RECONNECT_SUBJECT_SUFFIX = ' · reconnect';

/** Test seam: a shorter deadline for tests that run against a real HTTP server. */
export const founderAlertTestHooks: { timeoutMs?: number } = {};

export type FounderAlertKind = 'signup' | 'connect';
export type FounderAlertOutcome = 'sent' | 'failed' | 'timeout' | 'skipped';

export interface SignupAlertInput {
  organizationId: string;
  workspaceName: string;
  email: string;
  plan: string;
  emailVerified: boolean;
  signedUpAt: Date;
  attribution?: SignupAttribution;
}

export interface AwsConnectedAlertInput {
  organizationId: string;
  userId: string;
  /** connected_at of the aws_accounts row this connection inserted. */
  connectedAt: Date;
}

interface PreparedAlert {
  subject: string;
  templateData: Record<string, string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERROR_NAME = /^[A-Za-z0-9_]{1,64}$/;

function recipient(): string | null {
  const value = process.env[FOUNDER_ALERT_RECIPIENT_ENV];
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed === '' ? null : trimmed;
}

function utcTime(at: Date): string {
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? 'unknown' : time.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function emailDomain(email: string): string {
  const at = email.lastIndexOf('@');
  return at > 0 && at < email.length - 1 ? email.slice(at + 1).toLowerCase() : 'unknown';
}

function logOutcome(outcome: Exclude<FounderAlertOutcome, 'skipped'>, kind: FounderAlertKind, organizationId: string, errorName?: string) {
  const org = UUID.test(organizationId) ? organizationId : 'unknown';
  const err = errorName === undefined ? '' : ` err=${ERROR_NAME.test(errorName) ? errorName : 'Error'}`;
  const line = `[FounderAlert] ${outcome} kind=${kind} org=${org}${err}`;
  if (outcome === 'sent') console.log(line);
  else console.error(line);
}

/**
 * Runs prepare + send under one deadline and logs exactly one outcome. Always
 * resolves. Whatever settles after the deadline is ignored.
 */
async function deliver(
  kind: FounderAlertKind,
  organizationId: string,
  prepare: () => Promise<PreparedAlert>
): Promise<FounderAlertOutcome> {
  const to = recipient();
  if (to === null) return 'skipped';

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  type Result = { outcome: 'sent' } | { outcome: 'failed'; errorName: string } | { outcome: 'timeout' };

  const deadline = new Promise<Result>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ outcome: 'timeout' });
    }, founderAlertTestHooks.timeoutMs ?? FOUNDER_ALERT_TIMEOUT_MS);
    timer.unref?.();
  });

  const attempt = (async (): Promise<Result> => {
    try {
      const alert = await prepare();
      const delivery: FounderAlertDelivery = await emailService.sendFounderAlert({
        to,
        subject: alert.subject,
        templateData: alert.templateData,
        signal: controller.signal,
      });
      return delivery.ok ? { outcome: 'sent' } : { outcome: 'failed', errorName: delivery.errorName };
    } catch (error: unknown) {
      return { outcome: 'failed', errorName: error instanceof Error ? error.name : 'Error' };
    }
  })();

  const result = await Promise.race([attempt, deadline]);
  clearTimeout(timer);
  if (result.outcome === 'failed') logOutcome('failed', kind, organizationId, result.errorName);
  else logOutcome(result.outcome, kind, organizationId);
  return result.outcome;
}

/**
 * The campaign rows: one per field present, or the single "none recorded" row.
 * Not "direct": without a campaign tag nothing about the visit is recorded.
 */
function campaignFields(attribution: SignupAttribution | undefined): Record<string, string> {
  if (!attribution) return { campaign: 'none recorded' };
  const rows: Record<string, string | undefined> = {
    campaignSource: attribution.utm_source,
    campaignMedium: attribution.utm_medium,
    campaignName: attribution.utm_campaign,
    referringSite: attribution.referrer_host,
    landingPage: attribution.landing_path,
  };
  return Object.fromEntries(Object.entries(rows).filter((row): row is [string, string] => row[1] !== undefined));
}

/** The signup alert's subject and fields, from the registration just committed. */
export function buildSignupAlert(input: SignupAlertInput): PreparedAlert {
  return {
    subject: SIGNUP_ALERT_SUBJECT,
    templateData: {
      heading: 'New signup',
      time: utcTime(input.signedUpAt),
      workspaceName: input.workspaceName,
      email: input.email,
      emailDomain: emailDomain(input.email),
      plan: input.plan,
      ...campaignFields(input.attribution),
      verified: input.emailVerified ? 'yes' : 'no',
      orgId: input.organizationId,
    },
  };
}

interface ConnectFacts {
  workspaceName: string;
  plan: string;
  signedUpAt: Date;
  email: string;
  emailVerified: boolean;
  /** aws_connection_completed rows recorded before this connection. */
  priorConnections: number;
  /** From the workspace's signup_completed event; absent for workspaces without a campaign. */
  attribution?: SignupAttribution;
}

export function buildAwsConnectedAlert(input: AwsConnectedAlertInput, facts: ConnectFacts): PreparedAlert {
  const reconnect = facts.priorConnections > 0;
  const minutes = Math.max(0, Math.floor((new Date(input.connectedAt).getTime() - new Date(facts.signedUpAt).getTime()) / 60000));
  return {
    subject: CONNECT_ALERT_SUBJECT + (reconnect ? RECONNECT_SUBJECT_SUFFIX : ''),
    templateData: {
      heading: reconnect ? 'AWS reconnected' : 'AWS connected',
      time: utcTime(input.connectedAt),
      connection: reconnect ? 'reconnect' : 'first',
      minutesSinceSignup: Number.isFinite(minutes) ? String(minutes) : 'unknown',
      workspaceName: facts.workspaceName,
      email: facts.email,
      emailDomain: emailDomain(facts.email),
      plan: facts.plan,
      ...campaignFields(facts.attribution),
      verified: facts.emailVerified ? 'yes' : 'no',
      orgId: input.organizationId,
    },
  };
}

/**
 * The connect alert's facts. analytics_events has organization-scoped RLS, so
 * this uses its own connection with the organization set for one transaction
 * (the analyticsEvents.ts pattern), never the request's connection.
 *
 * "Before this connection" is decided without the request path waiting on
 * anything: the funnel row for this connection is written in a transaction
 * that starts after the aws_accounts INSERT's transaction committed, so its
 * created_at is later than this connection's connected_at (both are the
 * transaction-start NOW()). Rows with created_at < connected_at are exactly
 * the earlier connections; this one's own row is never counted.
 */
async function loadConnectFacts(input: AwsConnectedAlertInput): Promise<ConnectFacts> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(workspaceTagSql({ local: true }), [input.organizationId]);
    const { rows } = await client.query(
      `SELECT o.name, o.subscription_tier, o.created_at, u.email, u.is_email_verified,
              (SELECT count(*)::int FROM analytics_events ae
                WHERE ae.organization_id = o.id
                  AND ae.event_name = 'aws_connection_completed'
                  AND ae.created_at < $3) AS prior_connections,
              (SELECT ae.properties FROM analytics_events ae
                WHERE ae.organization_id = o.id
                  AND ae.event_name = 'signup_completed'
                ORDER BY ae.created_at
                LIMIT 1) AS signup_properties
         FROM organizations o, users u
        WHERE o.id = $1 AND u.id = $2`,
      [input.organizationId, input.userId, input.connectedAt]
    );
    await client.query('ROLLBACK');
    if (rows.length === 0) {
      const missing = new Error('workspace or user not found');
      missing.name = 'NotFound';
      throw missing;
    }
    const row = rows[0];
    return {
      workspaceName: row.name,
      plan: row.subscription_tier,
      signedUpAt: row.created_at,
      email: row.email,
      emailVerified: row.is_email_verified === true,
      priorConnections: Number(row.prior_connections) || 0,
      attribution: attributionFromEventProperties(row.signup_properties),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Alert the founder that a workspace signed up. Never rejects. */
export function notifySignupAlert(input: SignupAlertInput): Promise<FounderAlertOutcome> {
  return deliver('signup', input.organizationId, async () => buildSignupAlert(input)).catch(() => 'failed' as const);
}

/** Alert the founder that a workspace connected AWS (first or reconnect). Never rejects. */
export function notifyAwsConnectedAlert(input: AwsConnectedAlertInput): Promise<FounderAlertOutcome> {
  return deliver('connect', input.organizationId, async () =>
    buildAwsConnectedAlert(input, await loadConnectFacts(input))
  ).catch(() => 'failed' as const);
}
