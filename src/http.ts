import { setTimeout as delay } from 'node:timers/promises';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly data: unknown,
  ) {
    super(`HTTP ${status}`);
  }
}

function retryAfterMs(value: string | null): number {
  if (!value) {
    return 0;
  }
  const seconds = Number(value);
  return Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now() || 0;
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Command responses can be empty, and gateway errors can be plain text.
    return text;
  }
}

export async function request<T>(url: string, options: RequestInit): Promise<T> {
  const maxRetries = 3;
  let attempt = 0;
  let lastError: unknown;
  let retryAfter = 0;
  while (attempt <= maxRetries) {
    if (attempt > 0) {
      const backoff = Math.max(100 * 2 ** attempt, retryAfter);
      await delay(backoff * (1 + Math.random() * 0.2));
    }
    retryAfter = 0;
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(5000) });
      const data = parseBody(await response.text());
      if (response.ok) {
        return data as T;
      }
      retryAfter = retryAfterMs(response.headers.get('Retry-After'));
      throw new HttpError(response.status, data);
    } catch (error) {
      // Repeating a bad password can lock the account. Only retry transport failures,
      // throttling and server errors.
      if (error instanceof HttpError && error.status !== 429 && error.status < 500) {
        throw error;
      }
      lastError = error;
      attempt++;
    }
  }
  throw lastError;
}
