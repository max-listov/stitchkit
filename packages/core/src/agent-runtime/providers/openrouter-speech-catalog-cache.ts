import {
  createOpenRouterSnapshotCache,
  validateOpenRouterSnapshotCacheBaseOptions,
} from './openrouter-snapshot-cache';
import {
  findOpenRouterSpeechModel,
  listOpenRouterSpeechModels,
  loadOpenRouterSpeechCatalogSnapshot,
  type OpenRouterSpeechCatalogSnapshot,
  OpenRouterSpeechCatalogSnapshotSchema,
  type OpenRouterSpeechModel,
  type OpenRouterSpeechModelFilter,
  type OpenRouterSpeechSnapshotOptions,
} from './openrouter-speech-catalog';

/** Persistence port for caching an {@link OpenRouterSpeechCatalogSnapshot} outside memory (Web Fetch-clean). */
export interface OpenRouterSpeechCatalogStore {
  read():
    | Promise<OpenRouterSpeechCatalogSnapshot | null>
    | OpenRouterSpeechCatalogSnapshot
    | null;
  write(snapshot: OpenRouterSpeechCatalogSnapshot): Promise<void> | void;
}

/** Options for {@link createOpenRouterSpeechCatalogCache}. */
export interface OpenRouterSpeechCatalogCacheOptions
  extends Omit<OpenRouterSpeechSnapshotOptions, 'signal'> {
  /** How long a snapshot remains `current` before the next read refreshes. Default 15 min. */
  readonly freshMs?: number;
  /** Wait window after a failed upstream refresh before retrying automatically. Default 60 s. */
  readonly retryBackoffMs?: number;
  /** Optional persistence store hydrated on first read and written after successful refreshes. */
  readonly store?: OpenRouterSpeechCatalogStore;
  /** Observer called when store hydration, store persistence, or upstream refresh fails. */
  readonly onError?: (error: unknown) => void;
}

/** Outcome of reading from an {@link OpenRouterSpeechCatalogCache}, discriminated by `status`. */
export type OpenRouterSpeechCatalogCacheReadResult =
  | {
      readonly status: 'current';
      readonly observedAt: string;
      readonly snapshot: OpenRouterSpeechCatalogSnapshot;
      readonly models: readonly OpenRouterSpeechModel[];
      readonly lastError?: undefined;
    }
  | {
      readonly status: 'stale';
      readonly observedAt: string;
      readonly snapshot: OpenRouterSpeechCatalogSnapshot;
      readonly models: readonly OpenRouterSpeechModel[];
      readonly lastError?: unknown;
    }
  | {
      readonly status: 'unavailable';
      readonly observedAt: null;
      readonly snapshot: null;
      readonly models: readonly [];
      readonly lastError?: unknown;
    };

/** Cached OpenRouter speech catalog reader with single-flight coalescing, TTL, retry backoff, and optional persistence. */
export interface OpenRouterSpeechCatalogCache {
  read(input?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
  }): Promise<OpenRouterSpeechCatalogCacheReadResult>;
  refresh(input?: {
    readonly signal?: AbortSignal;
  }): Promise<OpenRouterSpeechCatalogCacheReadResult>;
  /**
   * Look up one speech model by exact `id`.
   * Returns `undefined` when the model is absent or when the cache `status` is `'unavailable'`.
   */
  getModel(
    id: string,
    input?: { readonly signal?: AbortSignal },
  ): Promise<OpenRouterSpeechModel | undefined>;
  /**
   * List speech models matching `filter`.
   * Returns `[]` when no model matches or when the cache `status` is `'unavailable'`.
   */
  listModels(
    filter?: OpenRouterSpeechModelFilter,
    input?: { readonly signal?: AbortSignal },
  ): Promise<readonly OpenRouterSpeechModel[]>;
}

/**
 * Create a Web Fetch-clean OpenRouter speech catalog cache with single-flight coalescing,
 * TTL freshness, retry backoff, stale fallback, and an optional pluggable persistence store.
 */
export function createOpenRouterSpeechCatalogCache(
  options: OpenRouterSpeechCatalogCacheOptions = {},
): OpenRouterSpeechCatalogCache {
  const { timeoutMs, freshMs, retryBackoffMs } =
    validateOpenRouterSnapshotCacheBaseOptions(options);
  const now = options.now ?? (() => new Date());

  const core = createOpenRouterSnapshotCache<
    OpenRouterSpeechCatalogSnapshot,
    OpenRouterSpeechModel
  >({
    schema: OpenRouterSpeechCatalogSnapshotSchema,
    freshMs,
    retryBackoffMs,
    now,
    ...(options.store !== undefined && { store: options.store }),
    ...(options.onError !== undefined && { onError: options.onError }),
    load: (signal) =>
      loadOpenRouterSpeechCatalogSnapshot({
        ...options,
        timeoutMs,
        signal,
        now,
      }),
  });

  return {
    read: core.read,
    refresh: core.refresh,
    async getModel(id, input) {
      const result = await core.read(input);
      return result.status !== 'unavailable'
        ? findOpenRouterSpeechModel(result.snapshot, id)
        : undefined;
    },
    async listModels(filter, input) {
      const result = await core.read(input);
      return result.status !== 'unavailable'
        ? listOpenRouterSpeechModels(result.snapshot, filter)
        : [];
    },
  };
}
