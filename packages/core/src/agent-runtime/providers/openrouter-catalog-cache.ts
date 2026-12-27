import {
  loadOpenRouterCatalogSnapshot,
  type OpenRouterCatalogSnapshot,
  OpenRouterCatalogSnapshotSchema,
  type OpenRouterSnapshotModel,
  type OpenRouterSnapshotOptions,
} from './openrouter-catalog';
import {
  findOpenRouterModel,
  listOpenRouterModels,
  type OpenRouterModelFilter,
  validateOpenRouterModelFilter,
} from './openrouter-catalog-query';
import { assertValidOpenRouterEndpointsFor } from './openrouter-models';
import {
  createOpenRouterSnapshotCache,
  validateOpenRouterSnapshotCacheBaseOptions,
} from './openrouter-snapshot-cache';

const DEFAULT_CONCURRENCY = 4;

/** Persistence port for caching an {@link OpenRouterCatalogSnapshot} outside memory (Web Fetch-clean). */
export interface OpenRouterCatalogStore {
  read(): Promise<OpenRouterCatalogSnapshot | null> | OpenRouterCatalogSnapshot | null;
  write(snapshot: OpenRouterCatalogSnapshot): Promise<void> | void;
}

/** Options for {@link createOpenRouterCatalogCache}. */
export interface OpenRouterCatalogCacheOptions
  extends Omit<OpenRouterSnapshotOptions, 'signal'> {
  /** How long a snapshot remains `current` before the next read refreshes. Default 15 min. */
  readonly freshMs?: number;
  /** Wait window after a failed upstream refresh before retrying automatically. Default 60 s. */
  readonly retryBackoffMs?: number;
  /** Optional persistence store hydrated on first read and written after successful refreshes. */
  readonly store?: OpenRouterCatalogStore;
  /** Observer called when store hydration, store persistence, or upstream refresh fails. */
  readonly onError?: (error: unknown) => void;
}

/** Outcome of reading from an {@link OpenRouterCatalogCache}, discriminated by `status`. */
export type OpenRouterCatalogCacheReadResult =
  | {
      readonly status: 'current';
      readonly observedAt: string;
      readonly snapshot: OpenRouterCatalogSnapshot;
      readonly models: readonly OpenRouterSnapshotModel[];
      readonly lastError?: undefined;
    }
  | {
      readonly status: 'stale';
      readonly observedAt: string;
      readonly snapshot: OpenRouterCatalogSnapshot;
      readonly models: readonly OpenRouterSnapshotModel[];
      readonly lastError?: unknown;
    }
  | {
      readonly status: 'unavailable';
      readonly observedAt: null;
      readonly snapshot: null;
      readonly models: readonly [];
      readonly lastError?: unknown;
    };

/** Cached OpenRouter catalog reader with single-flight coalescing, TTL, retry backoff, and optional persistence. */
export interface OpenRouterCatalogCache {
  read(input?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
  }): Promise<OpenRouterCatalogCacheReadResult>;
  refresh(input?: {
    readonly signal?: AbortSignal;
  }): Promise<OpenRouterCatalogCacheReadResult>;
  /**
   * Look up one model by `id` or `canonicalSlug`.
   * Returns `undefined` when the model is absent or when the cache `status` is `'unavailable'`.
   * Admission and billing callers must use {@link read} to observe `'stale'` and `'unavailable'` explicitly.
   */
  getModel(
    idOrSlug: string,
    input?: { readonly signal?: AbortSignal },
  ): Promise<OpenRouterSnapshotModel | undefined>;
  /**
   * List models matching `filter`.
   * Returns `[]` when no model matches or when the cache `status` is `'unavailable'`.
   * Admission and billing callers must use {@link read} to observe `'stale'` and `'unavailable'` explicitly.
   */
  listModels(
    filter?: OpenRouterModelFilter,
    input?: { readonly signal?: AbortSignal },
  ): Promise<readonly OpenRouterSnapshotModel[]>;
}

/**
 * Create a Web Fetch-clean OpenRouter catalog cache with single-flight coalescing,
 * TTL freshness, retry backoff, stale fallback, and an optional pluggable persistence store.
 */
export function createOpenRouterCatalogCache(
  options: OpenRouterCatalogCacheOptions = {},
): OpenRouterCatalogCache {
  const { timeoutMs, freshMs, retryBackoffMs } =
    validateOpenRouterSnapshotCacheBaseOptions(options);
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new RangeError('concurrency must be an integer from 1 to 16');
  }
  assertValidOpenRouterEndpointsFor(options.endpointsFor);
  const endpointsFor =
    options.endpointsFor !== undefined ? [...options.endpointsFor] : undefined;
  const now = options.now ?? (() => new Date());

  const core = createOpenRouterSnapshotCache<
    OpenRouterCatalogSnapshot,
    OpenRouterSnapshotModel
  >({
    schema: OpenRouterCatalogSnapshotSchema,
    freshMs,
    retryBackoffMs,
    now,
    ...(options.store !== undefined && { store: options.store }),
    ...(options.onError !== undefined && { onError: options.onError }),
    load: (signal) =>
      loadOpenRouterCatalogSnapshot({
        ...options,
        timeoutMs,
        concurrency,
        ...(endpointsFor !== undefined && { endpointsFor }),
        signal,
        now,
      }),
  });

  return {
    read: core.read,
    refresh: core.refresh,
    async getModel(idOrSlug, input) {
      const result = await core.read(input);
      return result.status !== 'unavailable'
        ? findOpenRouterModel(result.snapshot, idOrSlug)
        : undefined;
    },
    async listModels(filter, input) {
      validateOpenRouterModelFilter(filter);
      const result = await core.read(input);
      return result.status !== 'unavailable'
        ? listOpenRouterModels(result.snapshot, filter)
        : [];
    },
  };
}
