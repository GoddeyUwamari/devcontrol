/**
 * Email Service
 * Sends transactional emails (invitation, verification, password reset) via Resend
 */

import fs from 'fs';
import path from 'path';
import Handlebars from 'handlebars';
import { Resend } from 'resend';
import { maskEmail } from '../utils/mask-email';

interface SendParams {
  to: string;
  subject: string;
  template: HandlebarsTemplateDelegate | null;
  templateData: Record<string, unknown>;
  operation: string;
}

interface InvitationEmailParams {
  to: string;
  organizationName: string;
  role: string;
  invitationToken: string;
}

interface VerificationEmailParams {
  to: string;
  fullName: string;
  verificationToken: string;
}

interface PasswordResetEmailParams {
  to: string;
  resetToken: string;
}

interface PaymentFailedEmailParams {
  to: string;
  organizationName: string;
  graceEndsAt: Date;
}

/** One founder alert (founder-alerts.service.ts): every value is rendered escaped. */
export interface FounderAlertEmailParams {
  to: string;
  subject: string;
  templateData: Record<string, string>;
  /** Aborts the Resend request (the SDK hands it to fetch). */
  signal: AbortSignal;
}

/**
 * How a founder alert went. Carries the provider's error name only -- never
 * its message, the recipient or the rendered email -- and is not logged here:
 * the caller writes the one outcome line.
 */
export type FounderAlertDelivery = { ok: true } | { ok: false; errorName: string };

export class EmailService {
  private resend: Resend | null = null;
  private invitationTemplate: HandlebarsTemplateDelegate | null = null;
  private verificationTemplate: HandlebarsTemplateDelegate | null = null;
  private passwordResetTemplate: HandlebarsTemplateDelegate | null = null;
  private paymentFailedTemplate: HandlebarsTemplateDelegate | null = null;
  private founderAlertTemplate: HandlebarsTemplateDelegate | null = null;

  constructor() {
    this.setupResendClient();
    this.invitationTemplate = this.loadTemplate('invitation-email.html');
    this.verificationTemplate = this.loadTemplate('verification-email.html');
    this.passwordResetTemplate = this.loadTemplate('password-reset-email.html');
    this.paymentFailedTemplate = this.loadTemplate('payment-failed-email.html');
    this.founderAlertTemplate = this.loadTemplate('founder-alert-email.html');
  }

  /**
   * Setup Resend email client
   */
  private setupResendClient(): void {
    const apiKey = process.env.RESEND_API_KEY;

    if (!apiKey) {
      console.warn('[Email Service] Resend not configured - email sending disabled');
      console.warn('  Required env var: RESEND_API_KEY');
      return;
    }

    this.resend = new Resend(apiKey);
  }

  /**
   * Load a Handlebars email template from backend/src/templates
   */
  private loadTemplate(filename: string): HandlebarsTemplateDelegate | null {
    try {
      const templatePath = path.join(__dirname, '../templates', filename);
      if (fs.existsSync(templatePath)) {
        const templateSource = fs.readFileSync(templatePath, 'utf-8');
        return Handlebars.compile(templateSource);
      }
      console.warn(`[Email Service] Template not found at: ${templatePath}`);
      return null;
    } catch (error: any) {
      console.error(`[Email Service] Failed to load template ${filename}:`, error.message);
      return null;
    }
  }

  private getFrontendUrl(): string {
    return process.env.FRONTEND_URL || 'http://localhost:3010';
  }

  private getSenderAddress(): string {
    return process.env.EMAIL_FROM || 'DevControl <noreply@devcontrol.app>';
  }

  /**
   * Render and send one transactional email via Resend. Deliberately never
   * throws: a delivery failure must not be distinguishable from success by
   * any caller -- in particular requestPasswordReset's account-enumeration-safe
   * response must not change based on whether the email actually went out.
   * Failures are logged with safe metadata only (operation, masked
   * recipient, provider error name/message) -- never the template data (which carries
   * the raw token) and never the full provider response object.
   */
  private async send(params: SendParams): Promise<boolean> {
    const { to, subject, template, templateData, operation } = params;

    if (!this.resend) {
      console.warn(`[Email Service] Skipped ${operation}: Resend not configured`);
      return false;
    }

    if (!template) {
      console.warn(`[Email Service] Skipped ${operation}: template not loaded`);
      return false;
    }

    try {
      const html = template(templateData);
      const result = await this.resend.emails.send({
        from: this.getSenderAddress(),
        to,
        subject,
        html,
      });

      if (result.error) {
        console.error(
          `[Email Service] ${operation} to ${maskEmail(to)} failed:`,
          result.error.name,
          result.error.message
        );
        return false;
      }

      console.log(`[Email Service] ${operation} sent to ${maskEmail(to)} (id: ${result.data?.id})`);
      return true;
    } catch (error: any) {
      console.error(`[Email Service] ${operation} to ${maskEmail(to)} threw:`, error?.message || 'unknown error');
      return false;
    }
  }

  /**
   * Send an organization invitation email. Only call this for a branch that
   * has actually persisted invitationToken somewhere it can later be looked
   * up -- the email only carries a link, it creates no state of its own.
   */
  async sendInvitationEmail(params: InvitationEmailParams): Promise<boolean> {
    const { to, organizationName, role, invitationToken } = params;
    // Fragment, not query string: the token is never sent to a server when
    // the link is opened, and the page removes it from the URL on load.
    const invitationUrl = `${this.getFrontendUrl()}/accept-invitation#token=${encodeURIComponent(invitationToken)}`;

    return this.send({
      to,
      subject: `You've been invited to join ${organizationName} on DevControl`,
      template: this.invitationTemplate,
      templateData: {
        organizationName,
        role,
        invitationUrl,
        year: new Date().getFullYear(),
      },
      operation: 'invitation email',
    });
  }

  async sendVerificationEmail(params: VerificationEmailParams): Promise<boolean> {
    const { to, fullName, verificationToken } = params;
    // Fragment, not query string: the token is never sent to a server when
    // the link is opened, and the page removes it from the URL on load.
    const verificationUrl = `${this.getFrontendUrl()}/verify-email#token=${verificationToken}`;

    return this.send({
      to,
      subject: 'Verify your email address',
      template: this.verificationTemplate,
      templateData: {
        fullName,
        verificationUrl,
        year: new Date().getFullYear(),
      },
      operation: 'verification email',
    });
  }

  async sendPasswordResetEmail(params: PasswordResetEmailParams): Promise<boolean> {
    const { to, resetToken } = params;
    // Fragment, not query string: the token is never sent to a server when
    // the link is opened, and the page removes it from the URL on load.
    const resetUrl = `${this.getFrontendUrl()}/reset-password#token=${resetToken}`;

    return this.send({
      to,
      subject: 'Reset your DevControl password',
      template: this.passwordResetTemplate,
      templateData: {
        resetUrl,
        year: new Date().getFullYear(),
      },
      operation: 'password reset email',
    });
  }

  /**
   * Payment-failure notification, sent to the organization owner when a
   * subscription invoice fails to pay (see StripeController.
   * handleInvoicePaymentFailed / StripeService.recordPaymentFailure). Only
   * ever carries the grace-period deadline and a link to the existing
   * Stripe Customer Portal -- never a card number, CVC, or any other
   * payment-method detail.
   */
  async sendPaymentFailedEmail(params: PaymentFailedEmailParams): Promise<boolean> {
    const { to, organizationName, graceEndsAt } = params;
    const billingUrl = `${this.getFrontendUrl()}/settings/billing`;

    return this.send({
      to,
      subject: `Action required: payment failed for ${organizationName}`,
      template: this.paymentFailedTemplate,
      templateData: {
        organizationName,
        graceEndsAtFormatted: graceEndsAt.toLocaleDateString('en-US', {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        }),
        billingUrl,
        year: new Date().getFullYear(),
      },
      operation: 'payment failed email',
    });
  }

  /**
   * Send one founder alert. Unlike send(), it writes no log line of its own
   * (the caller logs exactly one outcome, even when it has stopped waiting)
   * and it passes `signal` to Resend, which hands it to fetch, so aborting it
   * cancels the HTTP request. Never throws.
   */
  async sendFounderAlert(params: FounderAlertEmailParams): Promise<FounderAlertDelivery> {
    const { to, subject, templateData, signal } = params;
    if (!this.resend) return { ok: false, errorName: 'ResendNotConfigured' };
    if (!this.founderAlertTemplate) return { ok: false, errorName: 'TemplateNotLoaded' };
    try {
      const html = this.founderAlertTemplate(templateData);
      if (signal.aborted) return { ok: false, errorName: 'AbortError' };
      const result = await this.resend.emails.send({ from: this.getSenderAddress(), to, subject, html }, { signal });
      if (result.error) return { ok: false, errorName: result.error.name || 'ResendError' };
      return { ok: true };
    } catch (error: unknown) {
      return { ok: false, errorName: error instanceof Error ? error.name : 'Error' };
    }
  }
}

// Export singleton instance
export const emailService = new EmailService();
