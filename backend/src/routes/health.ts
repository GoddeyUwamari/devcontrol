import { RequestHandler } from 'express';

/**
 * GET /health, public: whether the API answers and reaches its database. It
 * says nothing about the environment; a deploy checks the mode on the host
 * (deploy/verify-production-mode.ts).
 */
export function healthHandler(db: { query(sql: string): Promise<unknown> }): RequestHandler {
  return async (_req, res) => {
    try {
      await db.query('SELECT 1');
      res.json({ status: 'ok', timestamp: new Date().toISOString(), database: 'connected' });
    } catch {
      res.status(500).json({ status: 'error', timestamp: new Date().toISOString(), database: 'disconnected' });
    }
  };
}
