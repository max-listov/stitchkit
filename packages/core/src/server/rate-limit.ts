import { createSweptMap } from './swept-map';

interface BucketEntry extends RateLimitConfig {
  tokens: number;
  lastRefill: number;
  lastSeen: number;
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

// A sweep must project the same balance as a read without advancing the clock
// or introducing extra rounding steps into a partially refilled bucket.
function balance(entry: BucketEntry, config: RateLimitConfig, now: number): number {
  if (config.max === 0) return 0;
  if (now <= entry.lastRefill) return entry.tokens;
  const elapsed = (now - entry.lastRefill) / 1000;
  return Math.min(config.max, entry.tokens + (elapsed / config.window) * config.max);
}

function observe(entry: BucketEntry, config: RateLimitConfig, now: number): number {
  // Reads and rejected attempts must not accumulate fractional rounding error.
  // A backward step preserves the balance already observed at the old clock.
  if (
    now < entry.lastSeen ||
    entry.max !== config.max ||
    entry.window !== config.window
  ) {
    entry.tokens = balance(entry, config, Math.max(entry.lastSeen, now));
    entry.lastRefill = now;
    entry.max = config.max;
    entry.window = config.window;
  }
  entry.lastSeen = now;
  return balance(entry, config, now);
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
 * consuming. Full buckets are swept on a 60-second timer and the map is capped at
 * `MAX_BUCKETS` (least-recently-used eviction); `destroy()` stops the timer.
 *
 * Use a distinct key per policy. The sweep uses the last observed policy.
 * Forced eviction at capacity lets a returning key start full.
 */
export function createRateLimiter() {
  const { store: buckets, destroy } = createSweptMap<BucketEntry>({
    intervalMs: 60_000,
    isExpired: (entry, now) => balance(entry, entry, now) >= entry.max,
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
        const available = observe(entry, config, now);
        if (available < 1) return false;
        entry.tokens = available - 1;
        entry.lastRefill = now;
        return true;
      }

      // Evict the least-recently-used bucket once the cap is hit — bounds
      // memory against a key-rotation flood between sweeps.
      if (buckets.size >= MAX_BUCKETS) {
        const lru = buckets.keys().next().value;
        if (lru !== undefined) buckets.delete(lru);
      }
      const fresh: BucketEntry = {
        max: config.max,
        window: config.window,
        tokens: config.max,
        lastRefill: now,
        lastSeen: now,
      };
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
      return Math.floor(observe(entry, config, Date.now()));
    },
  };
}
