/**
 * Bounded in-memory single-use replay guard with TTL expiration and fail-closed
 * capacity handling (`onFull: 'reject'` by default, or opt-in `'evict'`).
 */
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';

const DEFAULT_REPLAY_MAX_ENTRIES = 4_096;
const DEFAULT_REPLAY_TTL_MS = 600_000;

/** Behaviour when {@link ReplayGuard} reaches `maxEntries` after pruning expired keys. */
export type ReplayGuardFullPolicy = 'reject' | 'evict';

/** Result returned by {@link ReplayGuard.consume}. */
export type ReplayConsumeResult = 'accepted' | 'replayed' | 'capacity_exceeded';

/** Configuration for {@link createReplayGuard}. */
export interface ReplayGuardConfig {
  /** Maximum tracked replay keys retained in memory (default 4096). */
  readonly maxEntries?: number;
  /** Default entry retention time in milliseconds (default 600000 = 10 min). */
  readonly ttlMs?: number;
  /**
   * Policy when `maxEntries` is still full after pruning expired entries:
   * - `'reject'` (default, fail-closed): refuse new keys with `'capacity_exceeded'`
   *   without evicting unexpired replay entries.
   * - `'evict'`: evict the oldest tracked entry to make room for the new key.
   */
  readonly onFull?: ReplayGuardFullPolicy;
  /** Optional millisecond clock for deterministic tests (default `Date.now`). */
  readonly now?: () => number;
}

/** Bounded single-use replay guard returned by {@link createReplayGuard}. */
export interface ReplayGuard {
  /** Configured default retention window in milliseconds. */
  readonly ttlMs: number;
  /**
   * Record `key` as used if absent or expired and return `'accepted'`; return
   * `'replayed'` when an unexpired entry already exists, or `'capacity_exceeded'`
   * when `maxEntries` is full under `onFull: 'reject'`.
   */
  consume(key: string, ttlOverrideMs?: number): ReplayConsumeResult;
  /** Return `true` if an unexpired entry currently exists for `key`. */
  has(key: string): boolean;
  /** Current number of unexpired tracked entries. */
  size(): number;
  /** Clear all tracked replay entries. */
  clear(): void;
}

/**
 * Create a bounded in-memory replay guard with TTL expiration and configurable
 * full-capacity handling (fail-closed `'reject'` by default, or opt-in `'evict'`).
 */
export function createReplayGuard(config: ReplayGuardConfig = {}): ReplayGuard {
  const maxEntries = config.maxEntries ?? DEFAULT_REPLAY_MAX_ENTRIES;
  assertPositiveSafeInteger('ReplayGuardConfig.maxEntries', maxEntries);
  const ttlMs = config.ttlMs ?? DEFAULT_REPLAY_TTL_MS;
  assertTimerMs('ReplayGuardConfig.ttlMs', ttlMs);
  const onFull = config.onFull ?? 'reject';
  if (onFull !== 'reject' && onFull !== 'evict') {
    throw new TypeError(
      `[stitchkit] ReplayGuardConfig.onFull must be "reject" or "evict" (got ${JSON.stringify(onFull)})`,
    );
  }
  const now = config.now ?? (() => Date.now());
  const seen = new Map<string, number>();

  function pruneExpired(currentMs: number): void {
    for (const [key, expiresAt] of seen) {
      if (expiresAt <= currentMs) {
        seen.delete(key);
      }
    }
  }

  function consume(key: string, ttlOverrideMs?: number): ReplayConsumeResult {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError(
        '[stitchkit] ReplayGuard.consume key must be a non-empty string',
      );
    }
    if (ttlOverrideMs !== undefined) {
      assertTimerMs('ReplayGuard.consume ttlOverrideMs', ttlOverrideMs);
    }
    const currentMs = now();
    const existing = seen.get(key);
    if (existing !== undefined) {
      if (existing > currentMs) {
        return 'replayed';
      }
      seen.delete(key);
    }
    if (seen.size >= maxEntries) {
      pruneExpired(currentMs);
    }
    if (seen.size >= maxEntries) {
      if (onFull === 'reject') {
        return 'capacity_exceeded';
      }
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    const retention =
      ttlOverrideMs !== undefined ? Math.max(ttlMs, ttlOverrideMs) : ttlMs;
    seen.set(key, currentMs + retention);
    return 'accepted';
  }

  function has(key: string): boolean {
    const existing = seen.get(key);
    if (existing === undefined) return false;
    if (existing <= now()) {
      seen.delete(key);
      return false;
    }
    return true;
  }

  function size(): number {
    pruneExpired(now());
    return seen.size;
  }

  function clear(): void {
    seen.clear();
  }

  return { ttlMs, consume, has, size, clear };
}
