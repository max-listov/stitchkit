import type { ManagedResourceContext } from '../application/resource';
import { assertTimerMs } from '../internal/deadline';
import { messageOf } from '../internal/error-message';
import { isPublicIp } from '../internal/request';
import { geoIpMaxAgeMs, geoIpStaleness } from './freshness';
import { finishRetire, type ReaderGeneration, retire } from './generation';
import { mapGeoIpRecord } from './record';
import { GeoIpFileRefusal } from './refusal';
import type {
  GeoIpDatabase,
  GeoIpReader,
  GeoIpResolver,
  GeoIpResolverOptions,
  GeoIpSnapshot,
} from './types';

/** How often a resolver re-reads its files unless `reload` says otherwise. */
const DEFAULT_RELOAD_INTERVAL_MS = 60_000;

const errorMessage = (error: unknown): string =>
  messageOf(error) || 'unknown reload error';

/**
 * Create a server-only GeoIP managed resource with atomic generation swaps.
 * Initial absence is non-fatal unless `required`; reload failure preserves the last good reader.
 * Changed files are re-read every 60 s and files built over 8 days ago are refused,
 * unless `reload` and `freshness` say otherwise.
 */
export function createGeoIpResolver<TPaths>(
  options: GeoIpResolverOptions<TPaths>,
): GeoIpResolver {
  // Taken here; the reload timer it paces starts only at `activate()`.
  const reloadIntervalMs =
    options.reload === false
      ? undefined
      : (options.reload?.intervalMs ?? DEFAULT_RELOAD_INTERVAL_MS);
  assertTimerMs('GeoIP reload intervalMs', reloadIntervalMs);
  const maxAgeMs = geoIpMaxAgeMs(options.freshness);
  const clock = options.clock ?? Date.now;
  const map = options.map ?? mapGeoIpRecord;
  let generation: ReaderGeneration | null = null;
  let snapshot: GeoIpSnapshot = Object.freeze({ state: 'uninitialized' });
  let reloadChain: Promise<boolean> = Promise.resolve(false);
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  /** The last failure, kept as the cause a required start rejects with. */
  let failure: unknown;
  /** The application's context from `start`, which hears the resolver's health. */
  let context: ManagedResourceContext | undefined;
  /**
   * A revision refused for what its files hold: not reopened while it stays on disk. Refused for
   * age, its build dates are kept, so a file built "in the future" is retried once that time comes.
   */
  let refused:
    | {
        readonly revision: string;
        readonly databases?: Readonly<Record<string, GeoIpDatabase>>;
      }
    | undefined;

  /** The `ready` snapshot of the serving generation, last-known-good when `reloadError` is given. */
  const ready = (
    current: ReaderGeneration,
    loadedAt: number | undefined,
    reloadError?: string,
  ): GeoIpSnapshot =>
    Object.freeze({
      state: 'ready',
      revision: current.revision,
      ...(loadedAt === undefined ? {} : { loadedAt }),
      ...(current.reader.databases ? { databases: current.reader.databases } : {}),
      ...failing(reloadError),
    });
  /** `reloadError` with the moment its run of failures began: kept while failures continue. */
  const failing = (reloadError: string | undefined) =>
    reloadError === undefined
      ? {}
      : { reloadError, reloadErrorSince: snapshot.reloadErrorSince ?? clock() };

  const swap = async (): Promise<boolean> => {
    if (closed) return false;
    let revision: string | null | undefined;
    try {
      revision = await options.loader.revision(options.paths);
      if (revision === null) throw new Error('GeoIP database is unavailable');
      if (generation && revision === generation.revision) {
        // The disk matches the active generation again: forget any previously refused candidate.
        refused = undefined;
        // The same files keep serving; they may have aged past the limit since they loaded.
        const aged = geoIpStaleness(generation.reader.databases, clock(), maxAgeMs);
        if (aged !== snapshot.reloadError) {
          if (aged !== undefined) options.onError?.(new Error(aged));
          snapshot = ready(generation, snapshot.loadedAt, aged);
        }
        return false;
      }
      if (refused?.revision === revision) {
        const stillRefused =
          !refused.databases || geoIpStaleness(refused.databases, clock(), maxAgeMs);
        if (stillRefused) return false;
      }
      refused = undefined;
      let next: GeoIpReader;
      try {
        next = await options.loader.open(options.paths, revision);
      } catch (error) {
        if (error instanceof GeoIpFileRefusal) refused = { revision };
        throw error;
      }
      if (closed) {
        await next.close?.();
        return false;
      }
      const stale = geoIpStaleness(next.databases, clock(), maxAgeMs);
      if (stale !== undefined) {
        refused = { revision, ...(next.databases ? { databases: next.databases } : {}) };
        try {
          await next.close?.();
        } catch (error) {
          options.onError?.(error);
        }
        throw new Error(stale);
      }
      const previous = generation;
      generation = { reader: next, revision, lookups: 0, retired: false };
      snapshot = ready(generation, clock());
      if (previous) await retire(previous, options.onError);
      return true;
    } catch (error) {
      if (revision === undefined || revision === null || refused?.revision !== revision) {
        refused = undefined;
      }
      failure = error;
      options.onError?.(error);
      snapshot = generation
        ? ready(generation, snapshot.loadedAt, errorMessage(error))
        : Object.freeze({ state: 'unavailable', ...failing(errorMessage(error)) });
      return false;
    }
  };
  /**
   * Tell the application what the snapshot says: `degraded` while no files serve or the serving
   * ones are last-known-good, so a resolver without `onError` is not silent. A required resolver
   * keeps `healthy` once started: reporting otherwise would close the application's admission
   * while the last good files still answer; its failures reach `onError` and `snapshot()`.
   */
  const reportHealth = (): void => {
    if (!context || options.required) return;
    const serving = snapshot.state === 'ready' && snapshot.reloadError === undefined;
    context.reportHealth(serving ? 'healthy' : 'degraded');
  };
  const reload = (): Promise<boolean> => {
    reloadChain = reloadChain.then(swap, swap).then((swapped) => {
      reportHealth();
      return swapped;
    });
    return reloadChain;
  };
  const close = async (): Promise<void> => {
    closed = true;
    context = undefined;
    if (timer) clearInterval(timer);
    timer = undefined;
    await reloadChain.catch(() => undefined);
    const current = generation;
    generation = null;
    if (current) await retire(current, options.onError);
    snapshot = Object.freeze({ state: 'uninitialized' });
    refused = undefined;
    failure = undefined;
  };

  return {
    id: options.id ?? 'geoip',
    required: options.required ?? false,
    async start(startContext) {
      closed = false;
      context = startContext;
      await reload();
      if (options.required && snapshot.state !== 'ready') {
        throw new Error(
          `GeoIP databases are required and none loaded: ${snapshot.reloadError}`,
          {
            cause: failure,
          },
        );
      }
      return { value: this };
    },
    activate() {
      if (reloadIntervalMs !== undefined && !timer) {
        timer = setInterval(() => void reload(), reloadIntervalMs);
        timer.unref?.();
      }
    },
    close,
    force: close,
    async resolve(ip) {
      if (!isPublicIp(ip)) return null;
      const current = generation;
      if (!current) return null;
      current.lookups += 1;
      try {
        return map(await current.reader.lookup(ip));
      } catch (error) {
        options.onError?.(error);
        return null;
      } finally {
        current.lookups -= 1;
        if (current.retired && current.lookups === 0)
          await finishRetire(current, options.onError);
      }
    },
    reload,
    snapshot: () => snapshot,
  };
}
