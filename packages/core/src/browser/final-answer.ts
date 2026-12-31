import { ApiError } from './api-error';

/**
 * Whether what a transport failed with says that the same call would fail again: a field of its own,
 * `retryable: false`. The field is read and not the class, so an error of another copy of a package
 * counts too. A getter is never run.
 */
export function refusesRepeat(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return Object.getOwnPropertyDescriptor(error, 'retryable')?.value === false;
}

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
