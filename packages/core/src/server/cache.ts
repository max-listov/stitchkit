import { abortError } from '../internal/abort-error';
import { abortReason } from '../internal/abort-race';
import { assertTimerMs } from '../internal/deadline';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { createSweptMap } from './swept-map';

interface Snapshot<T> {
  value: T;
  storedAt: number;
  expiresAt: number;
  staleUntil: number;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown; retry?: true };

const MAX_INVALIDATION_RETRIES = 3;

interface Flight<T> {
  controller: AbortController;
  waiters: Set<(result: Outcome<T>) => void>;
  background: boolean;
  timer: ReturnType<typeof setTimeout>;
}

interface Slot<T> {
  snapshot?: Snapshot<T>;
  flight?: Flight<T>;
}

export interface CacheOptions {
  /** Oldest key first, including loading keys. Default 1,000. */
  maxEntries?: number;
  /** Concurrent loaders, including aborted work yet to settle. Default 32. */
  maxLoads?: number;
  /** Total pending readers across keys. Default 1,000. */
  maxWaiters?: number;
  /** Deadline for a shared load, including refresh. Default 30,000 ms. */
  loadTimeoutMs?: number;
}

export interface CacheLoadOptions {
  /** Freshness in seconds, measured from successful completion. */
  maxAgeSeconds: number;
  /** Extra seconds during which a read can serve stale and start one refresh. */
  staleWhileRevalidateSeconds?: number;
  /** Cancels this reader alone. */
  signal?: AbortSignal;
}

function duration(name: string, seconds: number): number {
  if (
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    seconds * 1000 > Number.MAX_SAFE_INTEGER
  )
    throw new RangeError(
      `cache ${name} must be a non-negative finite duration in seconds`,
    );
  return seconds * 1000;
}

function publish<T>(flight: Flight<T>, outcome: Outcome<T>) {
  clearTimeout(flight.timer);
  for (const complete of flight.waiters) complete(outcome);
  flight.waiters.clear();
}

function cancel<T>(slot: Slot<T>, outcome: Exclude<Outcome<T>, { ok: true }>) {
  const flight = slot.flight;
  if (!flight) return;
  slot.flight = undefined;
  clearTimeout(flight.timer);
  flight.controller.abort(outcome.error);
  publish(flight, outcome);
}

async function runFlight<T>(
  slot: Slot<T>,
  flight: Flight<T>,
  loader: (signal: AbortSignal) => T | Promise<T>,
  ttl: number,
  grace: number,
  onEmptyFailure: () => void,
  onFinally: () => void,
): Promise<void> {
  try {
    if (flight.controller.signal.aborted) return;
    const value = await loader(flight.controller.signal);
    if (slot.flight !== flight) return;
    const storedAt = Date.now();
    slot.snapshot = {
      value,
      storedAt,
      expiresAt: storedAt + ttl,
      staleUntil: storedAt + ttl + grace,
    };
    slot.flight = undefined;
    publish(flight, { ok: true, value });
  } catch (error) {
    if (slot.flight !== flight) return;
    slot.flight = undefined;
    if (!slot.snapshot) onEmptyFailure();
    publish(flight, { ok: false, error });
  } finally {
    onFinally();
  }
}

/** Per-instance bounded TTL cache. Keys must include the complete authorization and variant scope. */
export function createCache<T = unknown>(options: CacheOptions = {}) {
  const {
    maxEntries = 1000,
    maxLoads = 32,
    maxWaiters = 1000,
    loadTimeoutMs = 30000,
  } = options;
  assertPositiveSafeInteger('cache.maxEntries', maxEntries);
  assertPositiveSafeInteger('cache.maxLoads', maxLoads);
  assertPositiveSafeInteger('cache.maxWaiters', maxWaiters);
  assertTimerMs('cache.loadTimeoutMs', loadTimeoutMs);
  const { store, destroy } = createSweptMap<Slot<T>>({
    intervalMs: 30000,
    isExpired: (slot, now) =>
      !slot.flight && (!slot.snapshot || slot.snapshot.staleUntil <= now),
  });
  let closed = false;
  let running = 0;
  let waiting = 0;

  function replace(key: string, slot: Slot<T>, retryPrevious = false) {
    const previous = store.get(key);
    store.delete(key);
    store.set(key, slot);
    if (previous) {
      const error = abortError('Cache entry replaced');
      cancel(
        previous,
        retryPrevious ? { ok: false, error, retry: true } : { ok: false, error },
      );
    }
    const oldest = store.size > maxEntries ? store.keys().next().value : undefined;
    if (oldest !== undefined) {
      const evicted = store.get(oldest);
      store.delete(oldest);
      if (evicted)
        cancel(evicted, { ok: false, error: abortError('Cache entry replaced') });
    }
  }

  function invalidate(prefix: string, retry = true) {
    // Detach all matching slots before calling any reentrant abort listeners.
    const removed: Slot<T>[] = [];
    for (const [key, slot] of store) {
      if (key.startsWith(prefix)) {
        store.delete(key);
        removed.push(slot);
      }
    }
    const error = abortError(retry ? 'Cache entry invalidated' : 'Cache destroyed');
    const outcome: Exclude<Outcome<T>, { ok: true }> = retry
      ? { ok: false, error, retry: true }
      : { ok: false, error };
    for (const slot of removed) cancel(slot, outcome);
  }

  function lookup(key: string): { hit: true; value: T } | { hit: false } {
    const snapshot = store.get(key)?.snapshot;
    return snapshot && Date.now() < snapshot.expiresAt
      ? { hit: true, value: snapshot.value }
      : { hit: false };
  }

  function stop(key: string, slot: Slot<T>, error: unknown) {
    if (store.get(key) !== slot) return;
    if (!slot.snapshot) store.delete(key);
    cancel(slot, { ok: false, error });
  }

  // A removable subscription, not one Promise.then per caller retained until a slow load ends.
  function join(
    key: string,
    slot: Slot<T>,
    flight: Flight<T>,
    signal?: AbortSignal,
  ): Promise<Outcome<T>> {
    return new Promise<Outcome<T>>((resolve) => {
      waiting++;
      const complete = (result: Outcome<T>) => {
        if (!flight.waiters.delete(complete)) return;
        waiting--;
        signal?.removeEventListener('abort', abort);
        resolve(result);
      };
      function abort() {
        if (!signal) return;
        const error = abortReason(signal);
        complete({ ok: false, error });
        if (!flight.background && flight.waiters.size === 0) stop(key, slot, error);
      }
      flight.waiters.add(complete);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  async function getOrLoad(
    key: string,
    loader: (signal: AbortSignal) => T | Promise<T>,
    policy: CacheLoadOptions,
  ): Promise<T> {
    if (closed) throw new Error('Cache destroyed');
    const { signal } = policy;
    if (signal?.aborted) throw abortReason(signal);
    const ttl = duration('maxAgeSeconds', policy.maxAgeSeconds);
    const grace = duration(
      'staleWhileRevalidateSeconds',
      policy.staleWhileRevalidateSeconds ?? 0,
    );
    for (let attempt = 0; ; attempt++) {
      if (closed) throw abortError('Cache destroyed');
      if (signal?.aborted) throw abortReason(signal);
      const now = Date.now();
      const existing = store.get(key);
      const slot: Slot<T> = existing ?? {};
      const snapshot = slot.snapshot;
      const until = snapshot ? Math.min(snapshot.expiresAt, snapshot.storedAt + ttl) : 0;
      if (snapshot && now < until) return snapshot.value;
      const stale =
        snapshot && now < Math.min(snapshot.staleUntil, until + grace)
          ? snapshot
          : undefined;
      if (!stale && waiting >= maxWaiters)
        throw new RangeError('cache.maxWaiters reached');
      if (slot.flight) {
        if (stale) return stale.value;
        const outcome = await join(key, slot, slot.flight, signal);
        if (outcome.ok) return outcome.value;
        if (!outcome.retry || attempt >= MAX_INVALIDATION_RETRIES) throw outcome.error;
        continue;
      }
      if (running >= maxLoads) {
        if (stale) return stale.value;
        throw new RangeError('cache.maxLoads reached');
      }

      const controller = new AbortController();
      const flight: Flight<T> = {
        controller,
        waiters: new Set(),
        background: !!stale,
        timer: setTimeout(
          () => stop(key, slot, abortError('Cache load timed out', 'TimeoutError')),
          loadTimeoutMs,
        ),
      };
      slot.flight = flight;
      running++;
      const start = () =>
        void runFlight(
          slot,
          flight,
          loader,
          ttl,
          grace,
          () => store.delete(key),
          () => {
            running--;
          },
        );

      if (stale) {
        start();
        return stale.value;
      }
      const pending = join(key, slot, flight, signal);
      if (!existing) replace(key, slot);
      start();
      const outcome = await pending;
      if (outcome.ok) return outcome.value;
      if (!outcome.retry || attempt >= MAX_INVALIDATION_RETRIES) throw outcome.error;
    }
  }

  return {
    destroy() {
      closed = true;
      invalidate('', false);
      destroy();
    },
    lookup,
    get(key: string): T | null {
      const result = lookup(key);
      return result.hit ? result.value : null;
    },
    getOrLoad,
    set(key: string, value: T, maxAgeSeconds: number) {
      if (closed) throw new Error('Cache destroyed');
      const storedAt = Date.now();
      const expiresAt = storedAt + duration('maxAgeSeconds', maxAgeSeconds);
      replace(
        key,
        { snapshot: { value, storedAt, expiresAt, staleUntil: expiresAt } },
        true,
      );
    },
    invalidate(prefix: string) {
      invalidate(prefix, true);
    },
    clear() {
      invalidate('', true);
    },
  };
}
