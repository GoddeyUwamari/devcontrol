/**
 * A reference ID for a failed save, shown to the customer and written to the server log
 * by the same call, so support can find the log line from what the customer quotes
 * (S2-1 review L-1). The form and the line are those of PR-P2's reportError
 * (services/error-reference.ts, not on this branch): once both are merged, its two
 * callers move to it and this file goes.
 *
 *   [ErrorReference] reference=DC-… surface=… code=… time=… route=… org=… detail=…
 */
import { randomInt } from 'crypto';

/** Consonants only: a reference can't hold an account ID, or a word. */
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';

export interface FailedSave {
  surface: string;
  code: string;
  /** Method and route pattern, never the URL. */
  route: string;
  organizationId: string;
  /** awsErrorForLog(error): the error's class and SQLSTATE, never its message. */
  detail: string;
}

/** Logs the failure under a new reference and returns the reference. */
export function logFailedSave({ surface, code, route, organizationId, detail }: FailedSave): string {
  const reference = `DC-${Array.from({ length: 12 }, () => LETTERS[randomInt(LETTERS.length)]).join('')}`;
  console.error(
    `[ErrorReference] reference=${reference} surface=${surface} code=${code} time=${new Date().toISOString()} route=${route} org=${organizationId} detail=${detail}`
  );
  return reference;
}
