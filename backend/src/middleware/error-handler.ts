import { Request, Response, NextFunction } from 'express';
import { ApiResponse } from '../types';
import { AppError } from '../utils/errors';
import { awsErrorForLog, errorStackFrames } from '../utils/aws-error-log';
import { safeErrorFields } from '../utils/safe-error-log';
import { types } from 'util';
import { errorResponse, reportError } from '../services/error-reference';

/** Body-parser's error for a request body that is not valid JSON. */
function isJsonParseError(err: unknown): boolean {
  return (err as { type?: unknown } | null)?.type === 'entity.parse.failed';
}

/**
 * The 4xx status of a request body the body parser rejected (too large,
 * unsupported encoding, undecodable), or undefined for any other error.
 * The parser marks these the http-errors way: `expose: true` and a 4xx
 * `status`. An undecodable body carries no `type`, so `type` is not required.
 */
function rejectedBodyStatus(err: unknown): number | undefined {
  const { expose, status } = (err ?? {}) as { expose?: unknown; status?: unknown };
  return expose === true && typeof status === 'number' && status >= 400 && status <= 499
    ? status
    : undefined;
}

/** An AWS SDK error's message is AWS's text (it names roles and accounts), so only its codes are logged; any other message is redacted. */
function loggableMessage(err: Error): string | undefined {
  return '$metadata' in err || '$fault' in err ? awsErrorForLog(err) : safeErrorFields(err).message;
}

/**
 * Whether a customer-facing answer may carry an unexpected error's own text:
 * only where NODE_ENV says development or test. Unset or anything else hides it.
 */
function showsRawErrors(): boolean {
  return process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
}

/**
 * The fields of an error that are logged -- never the error object itself.
 * An AppError's code is a fixed identifier, so it is logged too.
 * A JSON parse error's message and stack quote the request body, so a fixed
 * message stands in for both.
 */
function loggableError(err: Error | AppError) {
  const { type, status, statusCode } = err as { type?: unknown; status?: unknown; statusCode?: unknown };
  const fields = {
    name: err.name,
    ...(err instanceof AppError && { code: err.code }),
    type: typeof type === 'string' ? type : undefined,
    status: typeof status === 'number' ? status : typeof statusCode === 'number' ? statusCode : undefined,
  };
  return isJsonParseError(err)
    ? { ...fields, message: 'Invalid JSON body' }
    : { ...fields, message: loggableMessage(err), stack: errorStackFrames(err) };
}

export const errorHandler = (
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  // Code can throw anything. What isn't an error is logged as its type only.
  if (!(err instanceof Error) && !types.isNativeError(err)) {
    res.status(500).json(errorResponse(reportError('http.unhandled', err)));
    return;
  }

  // Log error with timestamp
  const timestamp = new Date().toISOString();
  console.error(`[${timestamp}] Error on ${req.method} ${req.path}:`, loggableError(err));

  // Determine status code and error code
  let statusCode = 500;
  let errorCode = 'INTERNAL_SERVER_ERROR';
  let errorMessage = 'Internal server error';
  const rejectedStatus = rejectedBodyStatus(err);

  if (err instanceof AppError) {
    statusCode = err.statusCode;
    errorCode = err.code;
    errorMessage = err.message;
  } else if (isJsonParseError(err)) {
    statusCode = 400;
    errorCode = 'INVALID_JSON';
    errorMessage = 'Invalid JSON body';
  } else if (rejectedStatus !== undefined) {
    // Fixed text: the parser's own message can quote request headers.
    statusCode = rejectedStatus;
    if (statusCode === 413) {
      errorCode = 'PAYLOAD_TOO_LARGE';
      errorMessage = 'Request body too large';
    } else if (statusCode === 415) {
      errorCode = 'UNSUPPORTED_MEDIA_TYPE';
      errorMessage = 'Unsupported request body encoding';
    } else {
      errorCode = 'BAD_REQUEST';
      errorMessage = 'Invalid request body';
    }
  } else if (showsRawErrors()) {
    errorMessage = err.message;
  } else {
    res.status(500).json(errorResponse(reportError('http.unhandled', err)));
    return;
  }

  const response: ApiResponse = {
    success: false,
    error: errorMessage,
    code: errorCode,
  };

  res.status(statusCode).json(response);
};

export const notFoundHandler = (
  req: Request,
  res: Response
): void => {
  const response: ApiResponse = {
    success: false,
    error: `Route ${req.method} ${req.path} not found`,
    code: 'NOT_FOUND',
  };

  res.status(404).json(response);
};
