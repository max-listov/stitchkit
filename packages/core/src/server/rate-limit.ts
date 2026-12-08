import { createSweptMap } from './swept-map';

interface BucketEntry {
  tokens: number;
  lastRefill: number;
}

/**
 * Token-bucket rate-limit parameters: burst capacity `max` and continuous
 * refill of `max / window` tokens per second (`window` is in seconds).
 *
 * Because tokens refill continuously while requests arrive, more than `max`
 * requests can pass across a span of `window` seconds (up to
 * `floor(max + (elapsed / window) * max)` requests: the `max` burst plus
 * refilled tokens); long-run sustained throughput is bounded by `max / window`
 * requests per second.
 */
export interface RateLimitConfig {
  /** Refill period in seconds over which a full bucket of `max` tokens regenerates (finite, `> 0`). */
  window: number;
  /** Bucket capacity (maximum immediate burst) and tokens refilled per `window` seconds (finite, `>= 0`). */
  max: number;
}

function assertRateLimitConfig(config: RateLimitConfig): void {
  if (!Number.isFinite(config.window) || config.window <= 0) {
    throw new RangeError(
      `[stitchkit] createRateLimiter: window must be a finite number > 0 (got ${String(config.window)})`,
    );
  }
  if (!Number.isFinite(config.max) || config.max < 0) {
    throw new RangeError(
      `[stitchkit] createRateLimiter: max must be a finite number >= 0 (got ${String(config.max)})`,
    );
  }
}

/** Refill a bucket's tokens for the time elapsed since its last refill. */
function refillBucket(entry: BucketEntry, config: RateLimitConfig, now: number): void {
  if (now <= entry.lastRefill) {
    // Re-anchor on backward clock steps without subtracting tokens so refill
    // resumes immediately on the next forward tick instead of stalling.
    entry.lastRefill = now;
    return;
  }
  const elapsed = (now - entry.lastRefill) / 1000;
  entry.tokens = Math.min(config.max, entry.tokens + (elapsed / config.window) * config.max);
  entry.lastRefill = now;
}

/**
 * Hard cap on tracked keys — without it an attacker rotating keys (e.g. a
 * spoofed IP) grows the bucket map unbounded between sweeps.
 */
const MAX_BUCKETS = 100_000;

/**
 * In-memory token-bucket rate limiter with burst capacity `config.max` and
 * continuous refill of `config.max / config.window` tokens per second (`window`
 * in seconds). More than `max` requests can pass across a `window`-second span
 * as tokens refill; sustained throughput stays bounded by `max / window` req/s.
 *
 * `check(key, config)` consumes one token and returns whether the request is
 * allowed; `remaining(key, config)` reports whole available tokens without
 * consuming. Idle keys are swept on a 60-second timer and the map is capped at
 * `MAX_BUCKETS` (least-recently-used eviction); `destroy()` stops the timer.
 *
 * `config` is per-call — reusing one `key` with two different configs lets
 * whichever call created the bucket fix its `max` / `window`. Key a bucket to
 * one config (one limiter per limit) if that matters.
 */
export function createRateLimiter() {
  const { store: buckets, destroy } = createSweptMap<BucketEntry>({
    intervalMs: 60_000,
    isExpired: (entry, now) => now - entry.lastRefill > 300_000,
  });

  return {
    destroy,
    /**
     * Refill `key` at `config.max / config.window` tokens/s (burst capacity
     * `config.max`, `config.window` in seconds), consume one token if available,
     * and return whether the request is allowed. Because refill is continuous,
     * deterministic burst tests should either finish within one refill interval
     * (`window / max` seconds) or freeze `Date.now()`.
     */
    check(key: string, config: RateLimitConfig): boolean {
      assertRateLimitConfig(config);
      const now = Date.now();
      const entry = buckets.get(key);

      if (entry) {
        // Re-insert on access — a `Map` keeps insertion order, so deleting and
        // re-adding moves this key to the newest end. The cap below then evicts
        // the genuinely least-recently-used key, not the oldest by birth.
        buckets.delete(key);
        buckets.set(key, entry);
        refillBucket(entry, config, now);
        if (entry.tokens < 1) return false;
        entry.tokens -= 1;
        return true;
      }

      // Evict the least-recently-used bucket once the cap is hit — bounds
      // memory against a key-rotation flood between sweeps.
      if (buckets.size >= MAX_BUCKETS) {
        const lru = buckets.keys().next().value;
        if (lru !== undefined) buckets.delete(lru);
      }
      const fresh: BucketEntry = { tokens: config.max, lastRefill: now };
      buckets.set(key, fresh);
      if (fresh.tokens < 1) return false;
      fresh.tokens -= 1;
      return true;
    },

    /**
     * Report whole tokens currently available for `key` after applying
     * continuous refill (`config.max / config.window` tokens/s), without
     * consuming a token.
     */
    remaining(key: string, config: RateLimitConfig): number {
      assertRateLimitConfig(config);
      const entry = buckets.get(key);
      if (!entry) return Math.floor(config.max);
      refillBucket(entry, config, Date.now());
      return Math.floor(entry.tokens);
    },
  };
}
