/**
 * A read of invoices, payments or refunds refused because this person is not a
 * workspace owner or admin. Its message is the server's own text, so a page
 * that shows an error's message shows that.
 */
export class BillingAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BillingAccessDeniedError';
  }
}

interface HttpError {
  response?: { status?: number; data?: { error?: unknown } };
}

/** The server's text for a refused (403) billing read, or null for any other failure. */
export function billingAccessDeniedText(error: unknown): string | null {
  const response = (error as HttpError | null)?.response;
  const text = response?.data?.error;
  return response?.status === 403 && typeof text === 'string' ? text : null;
}

/** Runs a billing read; a refused one throws BillingAccessDeniedError, any other failure is unchanged. */
export async function billingRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const text = billingAccessDeniedText(error);
    throw text === null ? error : new BillingAccessDeniedError(text);
  }
}
