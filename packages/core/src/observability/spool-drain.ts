/**
 * Single-flight in-process drain and explicit `flush()` coordination for
 * `createSpoolCore`. Kept separate from `spool-core.ts` so `createSpoolCore`
 * stays bounded and all delivery-concurrency invariants live in one place.
 *
 * Concurrency invariants:
 * - One active delivery per record key across `write()`, `drainAhead()`,
 *   background auto-drain, and explicit `flush()` (`inFlight` + `liveWriters`).
 * - Within a `group`, records are never offered out of insertion order: if an
 *   earlier key is in flight or refused, later keys of that group wait or stop.
 * - Background auto-drain stops after 3 consecutive ungrouped refusals (reset
 *   on any success) so a single poison record never blocks healthy records
 *   behind it while an unavailable database is never stormed.
 * - Explicit `flush()` attempts every unblocked key present when called, waits
 *   for acknowledgement/compaction on disk, and serializes cleanly with
 *   `recover()`.
 */
import type { SpoolCoreConfig, SpoolRecovery } from './spool-core';

const AUTO_DRAIN_FAILURE_LIMIT = 3;

export interface SpoolDrainDeps<T> {
  readonly config: SpoolCoreConfig<T>;
  readonly undelivered: Map<string, T>;
  readonly acknowledge: (key: string) => Promise<void>;
  readonly awaitDisk: () => Promise<void>;
}

export interface SpoolDrainCoordinator<T> {
  /** Track a live `write(record)` call so concurrent `flush()` / `drainAhead()` never steal its own record. */
  trackLiveWrite<R extends { readonly outcome: string }>(
    key: string,
    work: () => Promise<R>,
  ): Promise<R>;
  /** Register and run one direct delivery from `write()`, returning its outcome or store error. */
  deliverDirect(
    key: string,
    record: T,
    spooled: boolean,
  ): Promise<{ ok: true } | { ok: false; storeError: unknown }>;
  /** Deliver earlier undelivered records of `group` ahead of `key`, joining any in-flight attempt. */
  drainAhead(group: string, key: string): Promise<boolean>;
  /** Trigger a single-flight background auto-drain after a successful `write()`. */
  scheduleAutoDrain(): void;
  /** Explicitly drain all currently undelivered records, safe alongside live `write()` calls. */
  flush(): Promise<SpoolRecovery>;
  /** Run `recover()` body exclusively after any active drain settles and with auto-drain paused. */
  runRecovery(work: () => Promise<SpoolRecovery>): Promise<SpoolRecovery>;
}

interface DrainPassContext<T> {
  readonly undelivered: Map<string, T>;
  readonly groupOf: ((record: T) => string) | undefined;
  readonly inFlight: Map<string, Promise<boolean>>;
  readonly liveWriters: Map<string, Promise<boolean>>;
  readonly deliverKey: (key: string, record: T, reportError: boolean) => Promise<boolean>;
}

async function executeDrainPass<T>(
  ctx: DrainPassContext<T>,
  mode: 'auto' | 'explicit',
  onKeyFailed?: (key: string) => void,
): Promise<SpoolRecovery> {
  const snapshot = [...ctx.undelivered];
  if (snapshot.length === 0) return { replayed: 0, failed: 0 };

  const stopped = new Set<string>();
  let replayed = 0;
  let failed = 0;
  let consecutiveFailures = 0;

  for (const [key, record] of snapshot) {
    if (!ctx.undelivered.has(key)) continue;
    replayed += 1;
    const group = ctx.groupOf?.(record);
    if (group !== undefined && stopped.has(group)) {
      failed += 1;
      onKeyFailed?.(key);
      continue;
    }

    const active = ctx.inFlight.get(key) ?? ctx.liveWriters.get(key);
    if (active !== undefined) {
      if (mode === 'auto') {
        if (group !== undefined) stopped.add(group);
        failed += 1;
        onKeyFailed?.(key);
        continue;
      }
      const ok = await active;
      if (!ok) {
        failed += 1;
        onKeyFailed?.(key);
        if (group !== undefined) stopped.add(group);
      }
      continue;
    }

    const ok = await ctx.deliverKey(key, record, true);
    if (ok) {
      consecutiveFailures = 0;
    } else {
      failed += 1;
      onKeyFailed?.(key);
      if (group !== undefined) stopped.add(group);
      if (mode === 'auto') {
        consecutiveFailures += 1;
        if (consecutiveFailures >= AUTO_DRAIN_FAILURE_LIMIT) break;
      }
    }
  }

  return { replayed, failed };
}

/** Build the single-flight drain coordinator shared by `write`, `flush`, and `recover`. */
export function createSpoolDrainCoordinator<T>(
  deps: SpoolDrainDeps<T>,
): SpoolDrainCoordinator<T> {
  const { config, undelivered, acknowledge, awaitDisk } = deps;
  const groupOf = config.group;
  const inFlight = new Map<string, Promise<boolean>>();
  const liveWriters = new Map<string, Promise<boolean>>();

  let activeDrain: Promise<SpoolRecovery> | undefined;
  let activeExplicit:
    | { readonly promise: Promise<SpoolRecovery>; readonly coveredKeys: Set<string> }
    | undefined;
  let autoDirty = false;
  let recovering: Promise<SpoolRecovery> | undefined;

  function deliverKey(key: string, record: T, reportError: boolean): Promise<boolean> {
    const existing = inFlight.get(key);
    if (existing !== undefined) return existing;
    let settled = false;
    const attempt = (async (): Promise<boolean> => {
      try {
        await config.write(record);
        if (undelivered.has(key)) await acknowledge(key);
        return true;
      } catch (error) {
        if (reportError) config.onSpoolError?.({ error, record });
        return false;
      } finally {
        settled = true;
        inFlight.delete(key);
      }
    })();
    if (!settled) inFlight.set(key, attempt);
    return attempt;
  }

  const passCtx: DrainPassContext<T> = {
    undelivered,
    groupOf,
    inFlight,
    liveWriters,
    deliverKey,
  };

  function startAutoDrain(): void {
    if (recovering !== undefined || undelivered.size === 0) return;
    if (activeDrain !== undefined) {
      autoDirty = true;
      return;
    }
    autoDirty = false;
    const pass = executeDrainPass(passCtx, 'auto')
      .catch((error: unknown): SpoolRecovery => {
        config.onSpoolError?.({ error });
        return { replayed: 0, failed: undelivered.size };
      })
      .finally(() => {
        if (activeDrain === pass) activeDrain = undefined;
        if (autoDirty && recovering === undefined && undelivered.size > 0) {
          autoDirty = false;
          startAutoDrain();
        }
      });
    activeDrain = pass;
  }

  return {
    trackLiveWrite<R extends { readonly outcome: string }>(
      key: string,
      work: () => Promise<R>,
    ): Promise<R> {
      let resolveStatus!: (ok: boolean) => void;
      const status = new Promise<boolean>((resolve) => {
        resolveStatus = resolve;
      });
      liveWriters.set(key, status);
      return (async (): Promise<R> => {
        let deliveredOk = false;
        try {
          const result = await work();
          deliveredOk = result.outcome === 'delivered';
          return result;
        } finally {
          if (liveWriters.get(key) === status) liveWriters.delete(key);
          resolveStatus(deliveredOk);
        }
      })();
    },

    async deliverDirect(key, record, spooled) {
      const existing = inFlight.get(key);
      if (existing !== undefined) {
        const ok = await existing;
        return ok
          ? { ok: true }
          : { ok: false, storeError: new Error('Delivery failed') };
      }
      if (spooled && !undelivered.has(key)) return { ok: true };
      let storeError: unknown;
      let succeeded = false;
      let settled = false;
      const attempt = (async (): Promise<boolean> => {
        try {
          await config.write(record);
          if (spooled) await acknowledge(key);
          succeeded = true;
          return true;
        } catch (error) {
          storeError = error;
          return false;
        } finally {
          settled = true;
          inFlight.delete(key);
        }
      })();
      if (!settled) inFlight.set(key, attempt);
      await attempt;
      return succeeded ? { ok: true } : { ok: false, storeError };
    },

    async drainAhead(group, key) {
      for (const [earlierKey, earlier] of [...undelivered]) {
        if (earlierKey === key) return true;
        if (groupOf?.(earlier) !== group) continue;
        const writer = liveWriters.get(earlierKey);
        if (writer !== undefined) {
          const ok = await writer;
          if (!ok) return false;
          continue;
        }
        const ok = await deliverKey(earlierKey, earlier, false);
        if (!ok) return false;
      }
      return true;
    },

    scheduleAutoDrain() {
      startAutoDrain();
    },

    async flush() {
      while (recovering !== undefined) await recovering;
      if (
        activeExplicit !== undefined &&
        [...undelivered.keys()].every((key) => activeExplicit?.coveredKeys.has(key))
      ) {
        return activeExplicit.promise;
      }
      if (activeDrain === undefined && undelivered.size === 0) {
        if (inFlight.size > 0) await Promise.all([...inFlight.values()]);
        await awaitDisk();
        if (undelivered.size === 0) return { replayed: 0, failed: 0 };
      }
      while (activeDrain !== undefined || recovering !== undefined) {
        const pending = activeDrain ?? recovering;
        if (pending !== undefined) await pending;
      }
      if (undelivered.size === 0) {
        if (inFlight.size > 0) await Promise.all([...inFlight.values()]);
        await awaitDisk();
        if (undelivered.size === 0) return { replayed: 0, failed: 0 };
      }

      const coveredKeys = new Set(undelivered.keys());
      const pass = (async (): Promise<SpoolRecovery> => {
        const result = await executeDrainPass(passCtx, 'explicit', (key) => {
          coveredKeys.delete(key);
        });
        await awaitDisk();
        return result;
      })().finally(() => {
        if (activeDrain === pass) activeDrain = undefined;
        if (activeExplicit?.promise === pass) activeExplicit = undefined;
        if (autoDirty && recovering === undefined && undelivered.size > 0) {
          autoDirty = false;
          startAutoDrain();
        }
      });
      activeDrain = pass;
      activeExplicit = { promise: pass, coveredKeys };
      return pass;
    },

    async runRecovery(work) {
      while (recovering !== undefined) await recovering;
      const run = (async (): Promise<SpoolRecovery> => {
        autoDirty = false;
        while (activeDrain !== undefined) await activeDrain;
        return work();
      })().finally(() => {
        if (recovering === run) recovering = undefined;
      });
      recovering = run;
      return run;
    },
  };
}
