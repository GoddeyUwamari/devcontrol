import { RequestHandler } from 'express';
import morgan from 'morgan';

/**
 * The extra request log for local work, or null: only an explicit
 * "development" turns it on, so an unset NODE_ENV does not. It prints the path
 * without the query string, which can hold unsubscribe tokens and search text.
 */
export function developmentRequestLogger(nodeEnv: string | undefined, stream?: { write(line: string): void }): RequestHandler | null {
  if (nodeEnv !== 'development') return null;
  const format: morgan.FormatFn = (tokens, req, res) =>
    [tokens.method(req, res), (tokens.url(req, res) ?? '').split('?')[0], tokens.status(req, res), tokens['response-time'](req, res), 'ms'].join(' ');
  return morgan(format, stream && { stream }) as RequestHandler;
}
