import { z } from 'zod';
import { backoffDelay } from './backoff-delay';
import { MAX_TIMER_MS } from './timers';

/** A retry pause is a timer delay: past `MAX_TIMER_MS` a timer fires at once. */
const RetryPauseSchema = z.number().int().positive().max(MAX_TIMER_MS);

export const BackoffPolicySchema = z
  .object({
    minDelayMs: RetryPauseSchema,
    maxDelayMs: RetryPauseSchema,
    /** Fraction of the computed delay that is randomised away, `0`–`1`. */
    jitter: z.number().min(0).max(1),
  })
  .strict()
  .readonly()
  .refine((policy) => policy.maxDelayMs >= policy.minDelayMs, {
    message: 'maxDelayMs must be at least minDelayMs',
  });
export type BackoffPolicy = z.infer<typeof BackoffPolicySchema>;

export interface Backoff {
  /** The next delay in milliseconds, doubling from `minDelayMs` and jittered. */
  next(): number;
  reset(): void;
}

/**
 * Exponential backoff with jitter, as a value.
 *
 * Jitter is the part that is easy to leave out and expensive to leave out: without it every
 * consumer that lost the same server retries at the same instant, and the recovering server is
 * hit by the whole fleet at once instead of a spread. The randomisation is subtractive — a delay
 * is never longer than the ceiling the caller declared, only shorter — so `maxDelayMs` remains a
 * real bound rather than an average.
 */
export function createBackoff(
  policy: BackoffPolicy,
  random: () => number = Math.random,
): Backoff {
  const parsed = BackoffPolicySchema.parse(policy);
  let attempt = 0;
  return {
    next() {
      attempt += 1;
      return backoffDelay(parsed, attempt, random);
    },
    reset() {
      attempt = 0;
    },
  };
}
