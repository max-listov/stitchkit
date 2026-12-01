import type { AgentRetryPolicy } from 'stitchkit/agent-runtime';

/**
 * A retry policy that waits at least as long as the provider asked.
 *
 * The runtime does not read `failure.retryAfterMs` on its own: it waits exactly what
 * `delayMs` returns. So the policy takes the longer of its own backoff and the
 * provider's `Retry-After`, and `maxRetryDurationMs` bounds the total — a retry whose
 * wait would cross it is not scheduled, and the failure surfaces instead.
 */
export function retryAfterPolicy(options: {
  maxAttempts: number;
  baseDelayMs: number;
  maxRetryDurationMs: number;
}): AgentRetryPolicy {
  return {
    maxAttempts: options.maxAttempts,
    maxRetryDurationMs: options.maxRetryDurationMs,
    delayMs: ({ attempt, failure }) =>
      Math.max(options.baseDelayMs * 2 ** (attempt - 1), failure.retryAfterMs ?? 0),
  };
}
