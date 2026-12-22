import express, { Express } from 'express';
import { bodySanitizerMiddleware, sanitizerMiddleware } from './sanitizer';

// ✅ Stripe and GitHub webhook endpoints need RAW body (for signature verification)
export const GITHUB_APP_WEBHOOK_PATH = '/api/webhooks/github-app';
export const RAW_BODY_PATHS = ['/api/stripe/webhook', '/api/webhooks/github', GITHUB_APP_WEBHOOK_PATH];

/**
 * The GitHub App webhook's own raw-body limit (d8a-build.md D8-N5). The
 * nginx location for this path uses the same 1m (founder step, §1.10). A
 * larger delivery gets 413 and is not stored.
 */
export const GITHUB_APP_WEBHOOK_BODY_LIMIT = '1mb';

/**
 * Mounts the request body parsers. Kept apart from server.ts so tests can run
 * the same parser chain without starting the server.
 */
export function applyBodyParsing(app: Express): void {
  app.use(
    '/api/stripe/webhook',
    express.raw({ type: 'application/json' })
  );
  app.use(
    '/api/webhooks/github',
    express.raw({ type: 'application/json' })
  );
  // Its own mount: Express prefix mounts match whole path segments, so the
  // legacy mount above does not cover this path.
  app.use(
    GITHUB_APP_WEBHOOK_PATH,
    express.raw({ type: 'application/json', limit: GITHUB_APP_WEBHOOK_BODY_LIMIT })
  );

  // Body parsing middleware - skip webhook routes to preserve raw body
  app.use((req, res, next) => {
    if (RAW_BODY_PATHS.includes(req.path)) {
      return next();
    }
    express.json()(req, res, next);
  });
  app.use((req, res, next) => {
    if (RAW_BODY_PATHS.includes(req.path)) {
      return next();
    }
    express.urlencoded({ extended: true })(req, res, next);
  });
}

/**
 * Whether a request path is one of RAW_BODY_PATHS as Express matches the raw
 * mounts above: case-insensitively and with or without a trailing "/".
 */
export function isRawBodyPath(path: string): boolean {
  const lower = path.toLowerCase();
  return RAW_BODY_PATHS.includes(lower.length > 1 && lower.endsWith('/') ? lower.slice(0, -1) : lower);
}

/**
 * Mounts the input sanitizer (middleware/sanitizer.ts), right after
 * applyBodyParsing. The one mount: server.ts and every test suite that runs
 * the sanitizer call this, so tests see the production order and skips.
 *
 * - A raw webhook body (a Buffer) is never touched, on any path: the
 *   sanitizer leaves binary values as they are.
 * - On a raw-body path the query string is not sanitized either, as before.
 *   The body is still passed through the sanitizer there: it is a Buffer or
 *   an empty object, unless a request to a variant of the path (a trailing
 *   "/" or different case) sent a form body, which is then sanitized.
 */
export function applyInputSanitizer(app: Express): void {
  app.use((req, res, next) => {
    if (isRawBodyPath(req.path)) {
      return bodySanitizerMiddleware(req, res, next);
    }
    sanitizerMiddleware(req, res, next);
  });
}
