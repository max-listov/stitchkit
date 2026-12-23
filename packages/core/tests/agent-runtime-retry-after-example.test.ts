/**
 * The guide's retry example: the runtime waits what `delayMs` returns and reads no
 * `Retry-After` of its own, so honouring a provider's `retryAfterMs` is the policy's job.
 */
import { describe, expect, test } from 'bun:test';
import { retryAfterPolicy } from '../examples/agent-runtime/retry-after-policy';
import {
  type AgentModelDriver,
  type AgentModelStreamPart,
  AgentProviderError,
  AgentRetryExhaustedError,
  type AgentRetryPolicy,
  completeText,
} from '../src/entrypoints/agent-runtime';

/** Rate-limited once with the given `Retry-After`, then answers. */
function rateLimitedOnce(
  retryAfterMs: number | undefined,
): AgentModelDriver & { calls: number } {
  return {
    provider: 'test',
    modelId: 'rate-limited-once',
    calls: 0,
    async stream() {
      this.calls += 1;
      if (this.calls === 1) {
        throw new AgentProviderError('rate limited', {
          provider: 'test',
          statusCode: 429,
          ...(retryAfterMs !== undefined && { retryAfterMs }),
        });
      }
      return {
        parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
          yield { type: 'text-delta', id: 't1', delta: 'ok' };
          yield {
            type: 'finish',
            finishReason: 'stop',
            usage: {
              inputTokens: { value: 1, provenance: 'provider-reported' },
              outputTokens: { value: 1, provenance: 'provider-reported' },
            },
          };
        })(),
      };
    },
  };
}

async function timed(driver: AgentModelDriver, retry: AgentRetryPolicy) {
  const started = performance.now();
  const result = await completeText({ driver, prompt: 'hi', retry });
  return { text: result.text, elapsedMs: performance.now() - started };
}

describe('retryAfterPolicy (guide example)', () => {
  test('waits the provider Retry-After when it is longer than the backoff', async () => {
    const driver = rateLimitedOnce(120);
    const { text, elapsedMs } = await timed(
      driver,
      retryAfterPolicy({ maxAttempts: 2, baseDelayMs: 1, maxRetryDurationMs: 10_000 }),
    );
    expect(text).toBe('ok');
    expect(driver.calls).toBe(2);
    expect(elapsedMs).toBeGreaterThanOrEqual(115);
  });

  test('falls back to its own backoff when the provider sent no Retry-After', () => {
    const policy = retryAfterPolicy({
      maxAttempts: 3,
      baseDelayMs: 50,
      maxRetryDurationMs: 10_000,
    });
    const failure = {
      reason: 'rate-limited',
      retryable: true,
      evidence: 'status',
    } as const;
    expect(policy.delayMs({ attempt: 1, failure })).toBe(50);
    expect(policy.delayMs({ attempt: 2, failure })).toBe(100);
    expect(
      policy.delayMs({ attempt: 2, failure: { ...failure, retryAfterMs: 400 } }),
    ).toBe(400);
  });

  test('a Retry-After past maxRetryDurationMs surfaces the failure instead of waiting', async () => {
    const driver = rateLimitedOnce(60_000);
    const started = performance.now();
    await expect(
      completeText({
        driver,
        prompt: 'hi',
        retry: retryAfterPolicy({
          maxAttempts: 2,
          baseDelayMs: 1,
          maxRetryDurationMs: 1_000,
        }),
      }),
    ).rejects.toBeInstanceOf(AgentRetryExhaustedError);
    expect(driver.calls).toBe(1);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('the runtime itself does not wait out Retry-After: a policy returning 0 retries at once', async () => {
    const driver = rateLimitedOnce(60_000);
    const { text, elapsedMs } = await timed(driver, { maxAttempts: 2, delayMs: () => 0 });
    expect(text).toBe('ok');
    expect(driver.calls).toBe(2);
    expect(elapsedMs).toBeLessThan(5_000);
  });
});
