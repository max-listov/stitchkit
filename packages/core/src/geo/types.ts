import type { ManagedResource, ManagedResourceContext } from '../application/resource';
import type { GeoAttribution } from './schema';

/**
 * MaxMind database paths for one reader generation: either a City or a Country
 * geographic database, plus an optional ASN database.
 */
export type MaxMindGeoIpPaths =
  | {
      readonly city: string;
      readonly country?: never;
      readonly asn?: string;
    }
  | {
      readonly country: string;
      readonly city?: never;
      readonly asn?: string;
    };

export interface MaxMindGeoIpLoaderOptions {
  /** Test seam; production loads the optional `maxmind` peer lazily. */
  readonly loadPeer?: () => Promise<unknown>;
}

/** One database file of a reader generation: where it is, what it holds, when it was built. */
export interface GeoIpDatabase {
  readonly path: string;
  /** The type the file declares, such as `GeoLite2-City`, `GeoLite2-Country` or `GeoLite2-ASN`. */
  readonly type: string;
  /** When the vendor built the file, in epoch milliseconds — not when it was downloaded. */
  readonly builtAt: number;
}

export interface GeoIpReader {
  lookup(ip: string): unknown | Promise<unknown>;
  close?(): void | Promise<void>;
  /** The files this reader answers from, by path key; the resolver checks their age and reports them. */
  readonly databases?: Readonly<Record<string, GeoIpDatabase>>;
}

/** Peer-neutral boundary implemented by a MaxMind adapter or a test fake. */
export interface GeoIpReaderLoader<TPaths = Readonly<Record<string, string>>> {
  /**
   * The files' identity. `null` is «no database» without a reason; a loader that knows which file
   * is missing throws instead, and its message becomes `reloadError`.
   */
  revision(paths: TPaths): string | null | Promise<string | null>;
  /** Open exactly the revision observed by the resolver, or reject if it moved. */
  open(paths: TPaths, expectedRevision: string): GeoIpReader | Promise<GeoIpReader>;
}

export interface GeoIpSnapshot {
  readonly state: 'uninitialized' | 'unavailable' | 'ready';
  readonly revision?: string;
  readonly loadedAt?: number;
  /** The files of the generation serving lookups, by path key, when its reader names them. */
  readonly databases?: Readonly<Record<string, GeoIpDatabase>>;
  /**
   * While `state` is `ready`, last-known-good: a refresh failed, or the serving files aged past
   * `freshness.maxAgeMs`; lookups still answer from them.
   */
  readonly reloadError?: string;
  /** When the current run of failures began (`clock()` ms); cleared by the next good load. */
  readonly reloadErrorSince?: number;
}

export interface GeoIpResolver extends ManagedResource {
  start(context: ManagedResourceContext): Promise<{ value: GeoIpResolver }>;
  resolve(ip: string): Promise<GeoAttribution | null>;
  reload(): Promise<boolean>;
  snapshot(): GeoIpSnapshot;
  /** Stop reloading and close the serving files; whoever starts it outside an application calls it. */
  close(context?: ManagedResourceContext): Promise<void>;
}

export interface GeoIpResolverOptions<TPaths = Readonly<Record<string, string>>> {
  readonly id?: string;
  /**
   * `true`: `start()` rejects when no database could be loaded, so the application does not come
   * up without them. Default `false`: the resolver starts `unavailable` and is optional in the graph.
   */
  readonly required?: boolean;
  readonly paths: TPaths;
  readonly loader: GeoIpReaderLoader<TPaths>;
  /** Re-read changed files from `activate()` on: every `intervalMs` (default 60 000); `false` never. */
  readonly reload?: false | { readonly intervalMs?: number };
  /**
   * Refuse a database built more than `maxAgeMs` ago (default 8 days) or in the future, as a
   * failed load; `false` accepts any build date. A reader that names no `databases` is not checked.
   */
  readonly freshness?: false | { readonly maxAgeMs?: number };
  readonly map?: (record: unknown) => GeoAttribution | null;
  readonly clock?: () => number;
  readonly onError?: (error: unknown) => void;
}
