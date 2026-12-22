/**
 * Input Sanitization Middleware
 * Prevents XSS attacks by sanitizing user input
 *
 * Mounted once, through applyInputSanitizer() in body-parsing.ts, by
 * server.ts and by every test suite that runs it.
 */

import { Request, Response, NextFunction } from 'express';
import { BadRequestError } from '../utils/errors';

/**
 * Sanitize a string to prevent XSS attacks
 * Converts HTML special characters to their entity equivalents
 */
function sanitizeString(str: string): string {
  if (typeof str !== 'string') return str;

  return str
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .replace(/\//g, '&#x2F;');
}

/**
 * The keys of an object that are walked: its own enumerable string keys,
 * read without calling any method on the object itself (a key named
 * "hasOwnProperty" is plain data). A "__proto__" key is dropped: writing it
 * into the output would set the output's prototype.
 */
function ownKeys(obj: object): string[] {
  return Object.keys(obj).filter((key) => key !== '__proto__');
}

/**
 * Raw bodies (express.raw gives a Buffer) and other binary views are left
 * exactly as they are: walking one would turn it into an object with one key
 * per byte.
 */
function isBinary(value: object): boolean {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

/**
 * Recursively sanitize an object
 * Handles nested objects and arrays
 */
function sanitizeObject(obj: any): any {
  // Handle null/undefined
  if (obj === null || obj === undefined) {
    return obj;
  }

  // Handle strings
  if (typeof obj === 'string') {
    return sanitizeString(obj);
  }

  // Handle arrays
  if (Array.isArray(obj)) {
    return obj.map(item => sanitizeObject(item));
  }

  // Handle objects
  if (obj && typeof obj === 'object') {
    const sanitized: any = {};
    for (const key of ownKeys(obj)) {
      sanitized[key] = sanitizeObject(obj[key]);
    }
    return sanitized;
  }

  // Return other types as-is (numbers, booleans, etc.)
  return obj;
}

/**
 * Fields that should NOT be sanitized
 * (e.g., password fields, hashed values, URLs, etc.)
 *
 * Matched as a case-insensitive SUBSTRING of a key: a key containing any of
 * these words, and everything under it, is left as sent. This is the rule
 * the sanitizer has always applied to the whole field path; applying it per
 * key gives the same answer, because every word is ASCII letters only and a
 * path's separators (".", "[", "]", digits) are not letters.
 */
const SKIP_SANITIZATION_FIELDS = [
  'password',
  'passwordHash',
  'password_hash',
  'currentPassword',
  'newPassword',
  'confirmPassword',
  'token',
  'refreshToken',
  'accessToken',
  'hash',
  // URL fields (contain forward slashes that shouldn't be encoded)
  'url',
  'successUrl',
  'cancelUrl',
  'returnUrl',
  'redirectUrl',
  'callbackUrl',
  'webhookUrl',
];
const SKIP_SANITIZATION_WORDS = SKIP_SANITIZATION_FIELDS.map((field) => field.toLowerCase());

/**
 * Keys that are also left as sent, matched EXACTLY (case-sensitive). As with
 * the words above, everything under such a key is left as sent too.
 *   - SAML: the IdP's signed response and its companions, and the IdP
 *     certificate, entity ID and claim URIs an owner saves. Encoding a "/" in
 *     any of them makes SSO fail. They are checked by signature or are
 *     owner-only configuration, and are never rendered as HTML.
 *   - Alert credentials: the SMTP password. Encoding it makes the SMTP
 *     login fail.
 */
const SKIP_SANITIZATION_EXACT_KEYS: ReadonlySet<string> = new Set([
  'SAMLResponse',
  'SAMLRequest',
  'RelayState',
  'idpCertificate',
  'idpEntityId',
  'attributeMapping',
  'smtpPass',
]);

/**
 * The custom webhook header values (alert settings, req.body.webhook.headers)
 * are left as sent too: encoding them makes the webhook login fail. Exempt,
 * with everything under it, is only the request BODY's top-level key named
 * exactly "webhook", when it holds an object whose key named exactly
 * "headers" holds a plain object. A "headers" key anywhere else (deeper in
 * the body, under an array, holding a string or an array, or in the query
 * string) is sanitized as usual.
 */
const WEBHOOK_KEY = 'webhook';
const WEBHOOK_HEADERS_KEY = 'headers';

/**
 * Where a value sits, as far as the webhook.headers exemption cares: 'body'
 * is the root of req.body, 'webhook' the value at req.body.webhook, and
 * undefined is anywhere else, including all of req.query.
 */
type WebhookPosition = 'body' | 'webhook' | undefined;

/** An object a parser builds for "{...}" input: not an array, Buffer or class instance. */
function isPlainObject(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Check if a field should be skipped during sanitization
 */
function shouldSkipField(fieldPath: string): boolean {
  const lower = fieldPath.toLowerCase();
  return SKIP_SANITIZATION_WORDS.some(word => lower.includes(word));
}

/** Whether a key, and everything under it, is left as sent. */
function isSkippedKey(key: string): boolean {
  return SKIP_SANITIZATION_EXACT_KEYS.has(key) || shouldSkipField(key);
}

/** Whether `key`, holding `value` in the object at `position`, is req.body.webhook.headers. */
function isWebhookHeaders(key: string, value: unknown, position: WebhookPosition): boolean {
  return position === 'webhook' && key === WEBHOOK_HEADERS_KEY && isPlainObject(value);
}

/**
 * The deepest nesting the sanitizer accepts, counting every object and array
 * (the top-level body or query object is level 1). Only a JSON body can get
 * this deep: the urlencoded parser refuses more than 32 bracket levels and the
 * query parser flattens anything past 5.
 */
export const SANITIZER_MAX_DEPTH = 64;

class SanitizerDepthError extends Error {}

/**
 * The walk behind sanitizeObjectSelective and sanitizeBody. `skip` says
 * whether a key above this value is on the skip list; `depth` is how many
 * objects and arrays enclose it; `position` is set only for the body root
 * and req.body.webhook (array items and everything deeper get undefined).
 * Each key is checked once, so the cost is linear in the size of the input
 * however deep or long its keys are.
 */
function sanitizeValue(value: unknown, skip: boolean, depth: number, position?: WebhookPosition): unknown {
  if (typeof value === 'string') {
    return skip ? value : sanitizeString(value);
  }
  if (value === null || typeof value !== 'object' || isBinary(value)) {
    return value;
  }
  if (depth >= SANITIZER_MAX_DEPTH) {
    throw new SanitizerDepthError();
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, skip, depth + 1));
  }

  const source = value as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  for (const key of ownKeys(source)) {
    const child = source[key];
    const skipKey = skip || isSkippedKey(key) || isWebhookHeaders(key, child, position);
    const childPosition: WebhookPosition = position === 'body' && key === WEBHOOK_KEY ? 'webhook' : undefined;
    sanitized[key] = sanitizeValue(child, skipKey, depth + 1, childPosition);
  }
  return sanitized;
}

/**
 * Sanitize object but skip certain fields
 */
function sanitizeObjectSelective(obj: any, parentKey: string = ''): any {
  return sanitizeValue(obj, parentKey !== '' && isSkippedKey(parentKey), 0);
}

/** sanitizeObjectSelective for req.body: the one place webhook.headers is exempt. */
function sanitizeBody(body: unknown): unknown {
  return sanitizeValue(body, false, 0, 'body');
}

/**
 * The 400 the error handler sends for input the sanitizer refuses, in its
 * usual { success, error, code } shape. The message is fixed and the stack is
 * one line, so a refused request logs one short line.
 */
function refusal(message: string): BadRequestError {
  const error = new BadRequestError(message);
  error.stack = `${error.name}: ${message}`;
  return error;
}

/**
 * Sanitizes req.body and, when `query` is true, req.query.
 *
 * Fails closed: input nested deeper than SANITIZER_MAX_DEPTH, or any error
 * while sanitizing, ends the request with a 400 through the error handler.
 * The unsanitized input is never passed on.
 */
function sanitizeRequest(req: Request, next: NextFunction, query: boolean): void {
  try {
    // Sanitize request body
    if (req.body && typeof req.body === 'object') {
      req.body = sanitizeBody(req.body);
    }

    // Sanitize query parameters
    if (query && req.query && typeof req.query === 'object') {
      req.query = sanitizeObjectSelective(req.query);
    }

    // Note: We don't sanitize req.params as they're typically controlled by routes
    // and should be validated with specific schemas instead
  } catch (error) {
    next(
      error instanceof SanitizerDepthError
        ? refusal('Request input is nested too deeply')
        : refusal('Invalid request input')
    );
    return;
  }
  next();
}

/**
 * Sanitizer Middleware
 * Sanitizes request body and query parameters to prevent XSS
 */
export function sanitizerMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  sanitizeRequest(req, next, true);
}

/**
 * The body only, for the raw-body webhook paths, whose query string has never
 * been sanitized.
 */
export function bodySanitizerMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  sanitizeRequest(req, next, false);
}

/**
 * Strict sanitizer for high-risk endpoints
 * Applies more aggressive sanitization
 */
export function strictSanitizerMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  try {
    // Remove all HTML tags completely for strict mode
    const stripHtml = (str: string): string => {
      if (typeof str !== 'string') return str;
      return str.replace(/<[^>]*>/g, '');
    };

    const sanitizeStrict = (obj: any): any => {
      if (obj === null || obj === undefined) return obj;
      if (typeof obj === 'string') return stripHtml(sanitizeString(obj));
      if (Array.isArray(obj)) return obj.map(sanitizeStrict);
      if (obj && typeof obj === 'object') {
        const sanitized: any = {};
        for (const key of ownKeys(obj)) {
          sanitized[key] = sanitizeStrict(obj[key]);
        }
        return sanitized;
      }
      return obj;
    };

    if (req.body) {
      req.body = sanitizeStrict(req.body);
    }
    if (req.query) {
      req.query = sanitizeStrict(req.query);
    }

    next();
  } catch (error) {
    console.error('Error in strict sanitizer middleware:', error);
    next();
  }
}

// Export individual sanitization functions for manual use
export { sanitizeString, sanitizeObject, sanitizeObjectSelective };
