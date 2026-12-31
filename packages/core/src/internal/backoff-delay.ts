/** The formula of a retry pause, apart from the schema of its policy: an HTTP client needs only this. */
import type { BackoffPolicy } from './backoff';

/**
 * The delay before retry number `attempt` (1-based) under `policy`: doubling
 * from `minDelayMs`, capped at `maxDelayMs`, with `jitter` subtracted. The one
 * formula behind `createBackoff` and every attempt-numbered retry schedule.
 */
export function backoffDelay(
  policy: BackoffPolicy,
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(
    policy.maxDelayMs,
    policy.minDelayMs * 2 ** Math.max(0, attempt - 1),
  );
  const spread = exponential * policy.jitter * random();
  return Math.max(1, Math.round(exponential - spread));
}
