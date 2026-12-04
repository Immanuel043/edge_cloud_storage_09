/**
 * Shared retry/abort helpers for chunked uploads and downloads.
 *
 * A chunk request is retried only when the failure can plausibly clear up on
 * its own (network drop, 408/425/429, 500/502/503/504). Anything else — an
 * expired session (401), a missing upload session (404), a file over quota
 * (413/507) — fails the transfer at once instead of hammering the server.
 */

/** A non-2xx response. Keeps the `HTTP <status>: <text>` message format. */
export class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number, statusText = '') {
    super(`HTTP ${status}: ${statusText}`);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * True when retrying the same request may succeed. Errors without an HTTP
 * status (fetch's TypeError on a network drop, a body read that failed) are
 * treated as transient.
 */
export function isRetryableTransferError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  if (error instanceof HttpStatusError) return RETRYABLE_STATUSES.has(error.status);
  return true;
}

/** Sleep that rejects with an AbortError as soon as `signal` aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * An AbortController that also aborts when `parent` does. Lets a transfer
 * stop its own in-flight requests (e.g. after one chunk fails for good)
 * without touching the caller's signal. Call `dispose` when done.
 */
export function linkedAbortController(parent?: AbortSignal): {
  controller: AbortController;
  dispose: () => void;
} {
  const controller = new AbortController();
  if (!parent) return { controller, dispose: () => {} };
  const onAbort = () => controller.abort(parent.reason);
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, dispose: () => {} };
  }
  parent.addEventListener('abort', onAbort, { once: true });
  return { controller, dispose: () => parent.removeEventListener('abort', onAbort) };
}
