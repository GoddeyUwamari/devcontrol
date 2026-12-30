/**
 * Keeps a late database query from stopping the server (H1d).
 *
 * A query on a released connection is refused with ConnectionReleasedError
 * (config/database.ts), already reported in the server log with a reference. The
 * caller gets it as a rejected promise. When that caller is itself work nobody
 * awaits, nothing handles the rejection, and Node would end the process and with
 * it every other request. Refusing the query already did what was needed.
 *
 * Node asks `process.emit('unhandledRejection', reason, promise)` whether anyone
 * handled a rejection, and ends the process when the answer is no. This answers
 * yes for that one error, by its class, and passes every other event on
 * untouched. No listener is added, on purpose: with one, Node would take every
 * unhandled rejection as handled, and it would have to raise the others itself.
 * So any other error still ends the process exactly as it did, an error that
 * wraps this one included. Should Node stop asking this way, a late query would
 * end the process again: late-query-guard.test.ts runs a real one.
 */
import { ConnectionReleasedError } from '../config/database';

export function keepRunningAfterLateQueries(): void {
  const emit = process.emit as (this: NodeJS.Process, event: string | symbol, ...args: unknown[]) => boolean;
  process.emit = function (this: NodeJS.Process, event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'unhandledRejection' && args[0] instanceof ConnectionReleasedError) return true;
    return emit.call(this, event, ...args);
  } as typeof process.emit;
}
