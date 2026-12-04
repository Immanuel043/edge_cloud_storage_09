/**
 * Thrown when the server status check returns a transient/ambiguous result
 * (network failure, 500, 503, etc.), or a chunk still fails with a retryable
 * status after its retries, and the upload checkpoint should be preserved.
 * Treated as retriable in the Dashboard UI — same as network errors.
 */
export class TransientUploadError extends Error {
  readonly transient = true as const;
  /** HTTP status of the last failed attempt, when there was one (e.g. 429). */
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'TransientUploadError';
    if (status !== undefined) this.status = status;
  }
}
