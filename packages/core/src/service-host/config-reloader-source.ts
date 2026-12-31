import { PolledJsonFile } from '../files/polled-json';
import type { JsonValueSchema } from '../files/regular-file';
import { watchFile } from '../files/watch-file';
import { abortReason } from '../internal/abort-race';
import { messageOf } from '../internal/error-message';
import { canonicalDigest } from '../internal/stable-digest';

/** Outcome of one read of a {@link ConfigSource}. */
export type ConfigSourceReading<TConfig> =
  | { readonly state: 'unchanged' }
  | { readonly state: 'missing' }
  | {
      readonly state: 'invalid';
      readonly detail: string;
      readonly failureKey: string;
      /** The source could not be read, so there may be a config nobody will tell of: ask again. */
      readonly retryable?: boolean;
    }
  | { readonly state: 'valid'; readonly config: TConfig; readonly digest: string };

/** Source of validated configuration snapshots with stable digests, which tells when one changed. */
export interface ConfigSource<TConfig> {
  read(): ConfigSourceReading<TConfig> | Promise<ConfigSourceReading<TConfig>>;
  /**
   * Call `changed` after every change, and once after a time in which changes could be missed, such
   * as a lost connection. It is called before the first `read`, and nothing is read without `changed`
   * after that. Returns the way to stop. A source that cannot tell returns an empty function, and its
   * owner calls `triggerReload`.
   */
  watch(changed: () => void, failed: (error: unknown) => void): () => void;
}

/** Options for {@link createJsonConfigSource}. */
export interface JsonConfigSourceOptions<TConfig> {
  readonly path: string;
  readonly schema: JsonValueSchema<TConfig>;
  readonly maxBytes?: number;
  readonly maxCacheBytes?: number;
  /** Optional custom digest function; defaults to `canonicalDigest(text)`. */
  readonly digest?: (config: TConfig, text: string) => string;
}

/** Clock abstraction for deterministic retry and timeout tests. */
export interface ConfigReloaderClock {
  now(): number;
  schedule(callback: () => void, delayMs: number): () => void;
}

export const DEFAULT_CONFIG_RELOADER_CLOCK: ConfigReloaderClock = {
  now: () => Date.now(),
  schedule(cb, ms) {
    const timer = globalThis.setTimeout(cb, ms);
    return () => globalThis.clearTimeout(timer);
  },
};

export function safeCallObserver(fn: (() => unknown) | undefined): void {
  if (!fn) return;
  try {
    const result: unknown = fn();
    if (result !== undefined && result !== null) {
      void Promise.resolve(result).catch(() => undefined);
    }
  } catch {
    // Observer errors must never disrupt reloader transitions.
  }
}

export function runBoundedOperation<T>(
  label: string,
  op: (signal: AbortSignal) => T | Promise<T>,
  timeoutMs: number,
  clock: ConfigReloaderClock,
  parent?: AbortSignal,
  onLate?: (value: T) => void,
): Promise<T> {
  const ctrl = new AbortController();
  const raw = Promise.resolve().then(() => op(ctrl.signal));
  void raw.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let cancel: (() => void) | null = null;
    const onParent = () => fail(parent ? abortReason(parent) : undefined);
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cancel?.();
      cancel = null;
      parent?.removeEventListener('abort', onParent);
      fn();
    };
    const fail = (err: unknown) =>
      settle(() => {
        ctrl.abort(err);
        reject(err);
      });
    if (parent?.aborted) fail(abortReason(parent));
    else {
      parent?.addEventListener('abort', onParent, { once: true });
      cancel = clock.schedule(
        () => fail(new Error(`${label} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    }
    raw.then(
      (v) => (settled ? onLate?.(v) : settle(() => resolve(v))),
      (e: unknown) => settle(() => reject(e)),
    );
  });
}

export async function validateConfigValue<TConfig>(
  validate: ((config: TConfig) => void | Promise<void>) | undefined,
  config: TConfig,
  digest: string,
): Promise<{ ok: true } | { ok: false; error: unknown; detail: string; key: string }> {
  if (!validate) return { ok: true };
  try {
    await validate(config);
    return { ok: true };
  } catch (error) {
    const detail = messageOf(error) || String(error);
    return {
      ok: false,
      error,
      detail,
      key: `validate:${digest}:${canonicalDigest(detail)}`,
    };
  }
}

/**
 * Create a {@link ConfigSource} over a JSON file: read with {@link PolledJsonFile}, told of by
 * {@link watchFile}.
 */
export function createJsonConfigSource<TConfig>(
  options: JsonConfigSourceOptions<TConfig>,
): ConfigSource<TConfig> {
  const polled = new PolledJsonFile(options.path, options.schema, {
    limit: options.maxBytes,
    maxCacheBytes: options.maxCacheBytes,
  });
  let unread: ConfigSourceReading<TConfig> | undefined;
  return {
    watch: (changed, failed) => watchFile(options.path, changed, { onError: failed }),
    read(): ConfigSourceReading<TConfig> {
      const changed = polled.readChanged();
      if (changed === null) return unread ?? { state: 'unchanged' };
      unread = undefined;
      if (changed.state === 'missing') return { state: 'missing' };
      if (changed.state === 'unreadable' || changed.state === 'invalid') {
        const failureKey = `${changed.state}:${canonicalDigest(changed.detail)}`;
        const reading = { state: 'invalid', detail: changed.detail, failureKey } as const;
        if (changed.state === 'invalid') return reading;
        unread = { ...reading, retryable: true };
        return unread;
      }
      const digest = options.digest
        ? options.digest(changed.value, changed.text)
        : canonicalDigest(changed.text);
      return { state: 'valid', config: changed.value, digest };
    },
  };
}
