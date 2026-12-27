import type { z } from 'zod';
import { abortReason, raceAbort } from '../../internal/abort-race';
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { assertValidOpenRouterApiKey } from './openrouter-http';
import { validateOpenRouterBaseUrl } from './openrouter-url';

export const DEFAULT_OPENROUTER_CATALOG_TIMEOUT_MS = 10_000;
export const DEFAULT_OPENROUTER_CATALOG_FRESH_MS = 15 * 60_000;
export const DEFAULT_OPENROUTER_CATALOG_RETRY_BACKOFF_MS = 60_000;

export interface OpenRouterSnapshotStorePort<TSnapshot> {
  read(): Promise<TSnapshot | null> | TSnapshot | null;
  write(snapshot: TSnapshot): Promise<void> | void;
}

export interface OpenRouterSnapshotCacheBaseOptions<TSnapshot> {
  readonly apiKey?: string | (() => string | Promise<string>);
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly freshMs?: number;
  readonly retryBackoffMs?: number;
  readonly store?: OpenRouterSnapshotStorePort<TSnapshot>;
  readonly onError?: (error: unknown) => void;
  readonly now?: () => Date;
}

export type OpenRouterSnapshotReadResult<TSnapshot, TModel> =
  | {
      readonly status: 'current';
      readonly observedAt: string;
      readonly snapshot: TSnapshot;
      readonly models: readonly TModel[];
      readonly lastError?: undefined;
    }
  | {
      readonly status: 'stale';
      readonly observedAt: string;
      readonly snapshot: TSnapshot;
      readonly models: readonly TModel[];
      readonly lastError?: unknown;
    }
  | {
      readonly status: 'unavailable';
      readonly observedAt: null;
      readonly snapshot: null;
      readonly models: readonly [];
      readonly lastError?: unknown;
    };

export interface OpenRouterSnapshotCacheCore<TSnapshot, TModel> {
  read(input?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
  }): Promise<OpenRouterSnapshotReadResult<TSnapshot, TModel>>;
  refresh(input?: {
    readonly signal?: AbortSignal;
  }): Promise<OpenRouterSnapshotReadResult<TSnapshot, TModel>>;
}

interface InFlightRefresh {
  readonly controller: AbortController;
  readonly promise: Promise<{ readonly succeeded: boolean }>;
  waiters: number;
}

async function waitForCatalogFlight(
  flight: InFlightRefresh,
  signal: AbortSignal | undefined,
  onOrphanCancel: (flight: InFlightRefresh, reason: unknown) => void,
): Promise<{ readonly succeeded: boolean }> {
  flight.waiters += 1;
  let released = false;
  const detach = (cancelReason?: unknown): void => {
    if (released) return;
    released = true;
    flight.waiters -= 1;
    if (flight.waiters === 0 && cancelReason !== undefined) {
      onOrphanCancel(flight, cancelReason);
    }
  };
  if (!signal) {
    try {
      return await flight.promise;
    } finally {
      detach();
    }
  }
  const onAbort = (): void => {
    detach(abortReason(signal));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await raceAbort(flight.promise, signal);
  } finally {
    signal.removeEventListener('abort', onAbort);
    detach();
  }
}

async function readStoredSnapshot<TSnapshot>(
  store: OpenRouterSnapshotStorePort<TSnapshot>,
  schema: z.ZodType<TSnapshot>,
  notifyError: (error: unknown) => void,
): Promise<TSnapshot | null> {
  try {
    const raw = await store.read();
    if (raw === null || raw === undefined) return null;
    const parsed = schema.safeParse(raw);
    if (parsed.success) return parsed.data;
    notifyError(parsed.error);
    return null;
  } catch (error) {
    notifyError(error);
    return null;
  }
}

/** Validate timer, body-limit, key, and URL options common to OpenRouter catalog caches. */
export function validateOpenRouterSnapshotCacheBaseOptions<TSnapshot>(
  options: OpenRouterSnapshotCacheBaseOptions<TSnapshot>,
): {
  readonly timeoutMs: number;
  readonly freshMs: number;
  readonly retryBackoffMs: number;
} {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPENROUTER_CATALOG_TIMEOUT_MS;
  const freshMs = options.freshMs ?? DEFAULT_OPENROUTER_CATALOG_FRESH_MS;
  const retryBackoffMs =
    options.retryBackoffMs ?? DEFAULT_OPENROUTER_CATALOG_RETRY_BACKOFF_MS;
  assertTimerMs('timeoutMs', timeoutMs, { absent: 'refused' });
  assertTimerMs('freshMs', freshMs, { absent: 'refused' });
  assertTimerMs('retryBackoffMs', retryBackoffMs, { absent: 'refused' });
  if (options.maxResponseBytes !== undefined) {
    assertPositiveSafeInteger('maxResponseBytes', options.maxResponseBytes, RangeError);
  }
  assertValidOpenRouterApiKey(options.apiKey);
  validateOpenRouterBaseUrl(options.baseUrl);
  return { timeoutMs, freshMs, retryBackoffMs };
}

/**
 * Shared single-flight, TTL, backoff, hydration and persistence core for OpenRouter catalog caches.
 */
export function createOpenRouterSnapshotCache<
  TSnapshot extends { readonly observedAt: string; readonly models: readonly TModel[] },
  TModel,
>(config: {
  readonly schema: z.ZodType<TSnapshot>;
  readonly freshMs: number;
  readonly retryBackoffMs: number;
  readonly now: () => Date;
  readonly store?: OpenRouterSnapshotStorePort<TSnapshot>;
  readonly onError?: (error: unknown) => void;
  readonly load: (signal: AbortSignal) => Promise<TSnapshot>;
}): OpenRouterSnapshotCacheCore<TSnapshot, TModel> {
  const { schema, freshMs, retryBackoffMs, now, store, onError, load } = config;

  let snapshot: TSnapshot | null = null;
  let hasLastError = false;
  let lastError: unknown;
  let nextRetryAtMs: number | null = null;
  let hydrated = false;
  let hydrationPromise: Promise<void> | null = null;
  let inFlight: InFlightRefresh | null = null;
  let latestGeneration = 0;
  let committedGeneration = 0;
  let writeChain: Promise<void> = Promise.resolve();

  const notifyError = (error: unknown): void => {
    try {
      onError?.(error);
    } catch {
      // Observer failures must not disrupt fallback reads.
    }
  };

  const isSnapshotFresh = (candidate: TSnapshot, nowMs: number): boolean => {
    const ageMs = nowMs - Date.parse(candidate.observedAt);
    return ageMs >= 0 && ageMs < freshMs;
  };

  const buildResult = (
    forceCurrent = false,
  ): OpenRouterSnapshotReadResult<TSnapshot, TModel> => {
    if (snapshot === null) {
      return {
        status: 'unavailable',
        observedAt: null,
        snapshot: null,
        models: [],
        ...(hasLastError && { lastError }),
      };
    }
    const current =
      forceCurrent || (!hasLastError && isSnapshotFresh(snapshot, now().getTime()));
    return current
      ? {
          status: 'current',
          observedAt: snapshot.observedAt,
          snapshot,
          models: snapshot.models,
        }
      : {
          status: 'stale',
          observedAt: snapshot.observedAt,
          snapshot,
          models: snapshot.models,
          ...(hasLastError && { lastError }),
        };
  };

  const ensureHydrated = (signal: AbortSignal | undefined): Promise<void> => {
    if (hydrated) return Promise.resolve();
    if (!store) {
      hydrated = true;
      return Promise.resolve();
    }
    hydrationPromise ??= readStoredSnapshot(store, schema, notifyError)
      .then((loaded) => {
        if (loaded !== null && snapshot === null) snapshot = loaded;
      })
      .finally(() => {
        hydrated = true;
        hydrationPromise = null;
      });
    return signal ? raceAbort(hydrationPromise, signal) : hydrationPromise;
  };

  const persistSnapshot = (generation: number, loaded: TSnapshot): Promise<void> => {
    if (!store) return Promise.resolve();
    const writeStep = writeChain.then(async () => {
      if (generation < committedGeneration) return;
      try {
        await store.write(loaded);
      } catch (storeError) {
        notifyError(storeError);
      }
    });
    writeChain = writeStep;
    return writeStep;
  };

  const startFlight = (): InFlightRefresh => {
    latestGeneration += 1;
    const generation = latestGeneration;
    const controller = new AbortController();
    const flight: InFlightRefresh = {
      controller,
      waiters: 0,
      promise: Promise.resolve().then(async () => {
        try {
          const loaded = await load(controller.signal);
          if (controller.signal.aborted || generation < committedGeneration) {
            return { succeeded: false };
          }
          committedGeneration = generation;
          snapshot = loaded;
          hasLastError = false;
          lastError = undefined;
          nextRetryAtMs = null;
          await persistSnapshot(generation, loaded);
          return { succeeded: true };
        } catch (error) {
          if (!controller.signal.aborted && generation >= committedGeneration) {
            hasLastError = true;
            lastError = error;
            nextRetryAtMs = now().getTime() + retryBackoffMs;
            notifyError(error);
          }
          return { succeeded: false };
        } finally {
          if (inFlight === flight) inFlight = null;
        }
      }),
    };
    inFlight = flight;
    return flight;
  };

  const cancelOrphanedFlight = (flight: InFlightRefresh, reason: unknown): void => {
    if (inFlight === flight) inFlight = null;
    flight.controller.abort(reason);
  };

  const read = async (
    input: { readonly signal?: AbortSignal; readonly forceRefresh?: boolean } = {},
  ): Promise<OpenRouterSnapshotReadResult<TSnapshot, TModel>> => {
    if (input.signal?.aborted) throw abortReason(input.signal);
    await ensureHydrated(input.signal);
    if (input.signal?.aborted) throw abortReason(input.signal);

    const forceRefresh = input.forceRefresh === true;
    const nowMs = now().getTime();

    if (!forceRefresh) {
      if (snapshot !== null && !hasLastError && isSnapshotFresh(snapshot, nowMs)) {
        return buildResult();
      }
      if (inFlight === null && nextRetryAtMs !== null && nowMs < nextRetryAtMs) {
        return buildResult();
      }
    }

    const flight = inFlight ?? startFlight();
    const outcome = await waitForCatalogFlight(
      flight,
      input.signal,
      cancelOrphanedFlight,
    );
    return buildResult(outcome.succeeded);
  };

  return {
    read,
    refresh: (input) => read({ ...input, forceRefresh: true }),
  };
}
