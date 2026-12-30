/**
 * Which request a server log line belongs to (PR-P2 review, L9). server.ts runs every
 * request inside it, so a failure reported deep in a service can name its route and
 * workspace without either being passed down. Logging only: nothing may decide access
 * or scope a query by it.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';

const current = new AsyncLocalStorage<Request>();

export function requestLogContext(req: Request, _res: Response, next: NextFunction): void {
  current.run(req, next);
}

/** The route as it was declared ("POST /api/remediation/:id/execute"), never the IDs in its URL, and the authenticated workspace. Empty outside a request. */
export function requestLogFields(): { route?: string; org?: string } {
  const req = current.getStore();
  if (!req) return {};
  const path: unknown = req.route?.path;
  return { route: `${req.method} ${req.baseUrl}${typeof path === 'string' ? path : ''}`, org: req.organizationId ?? undefined };
}
