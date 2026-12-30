/**
 * What a failed scan says (PR-P2b, F1-F5): the server's own fixed text, which names the real
 * cause and carries a reference, or one neutral line when the server sent none. A page never
 * decides by itself that a failed scan is about the AWS connection.
 */

/** Approved copy (T11). */
export const SCAN_DIDNT_FINISH_TEXT = "The scan didn't finish. Try again in a few minutes."

/**
 * The note of a scan that finished and saved what it could, but not every step (PR-P2b M1): the
 * server's own fixed text ("Some discovery steps didn't complete, ..."). Null when all of it
 * completed. A page shows it instead of its plain "scan complete" message.
 */
export function incompleteScanText(result: { errors?: readonly string[] | null }): string | null {
  return result.errors?.length ? result.errors.join(' ') : null
}

/**
 * The message for a failed POST /api/services/discover. Only the answer's `error` text is shown:
 * the server sends fixed texts there. An error that never got an answer (network, timeout) has
 * only the HTTP client's own text, which is never shown.
 */
export function scanFailureText(error: unknown): string {
  const data = (error as { response?: { data?: unknown } } | null | undefined)?.response?.data
  const text = typeof data === 'object' && data !== null ? (data as { error?: unknown }).error : undefined
  // A sentence, not a code ("aws_not_connected"): older servers put one in `error`.
  return typeof text === 'string' && /\s/.test(text.trim()) ? text : SCAN_DIDNT_FINISH_TEXT
}
