import { ApiError } from './api-error';

/**
 * Whether the service answered and would answer the same again: what it said with `retryable`, or
 * without a word any `4xx` but `408` and `429`.
 */
export function isFinalAnswer(error: unknown): boolean {
  if (!ApiError.is(error)) return false;
  if (error.retryable !== undefined) return !error.retryable;
  const { status } = error;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}
