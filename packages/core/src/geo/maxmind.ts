import { realpath, stat } from 'node:fs/promises';
import { z } from 'zod';
import { errnoOf } from '../internal/errno';
import { normalizeIpLiteral } from '../internal/request';
import { isRecord } from '../internal/typed';
import { GeoIpFileRefusal } from './refusal';
import type {
  GeoIpDatabase,
  GeoIpReader,
  GeoIpReaderLoader,
  MaxMindGeoIpLoaderOptions,
  MaxMindGeoIpPaths,
} from './types';

interface StructuralMaxMindReader {
  get(ip: string): unknown;
  close?(): void | Promise<void>;
  readonly metadata?: unknown;
}

/** The metadata facts of a MaxMind reader this adapter validates and guards on. */
const MaxMindMetadataSchema = z.object({
  databaseType: z.string().trim().min(1),
  buildEpoch: z.date(),
  ipVersion: z.union([z.literal(4), z.literal(6)]).optional(),
});

type MaxMindPrimaryKey = 'city' | 'country';
type MaxMindDatabaseKey = MaxMindPrimaryKey | 'asn';

interface ResolvedMaxMindPaths {
  readonly primary: { readonly key: MaxMindPrimaryKey; readonly path: string };
  readonly asn?: string;
}

interface VerifiedMaxMindDatabase {
  readonly database: GeoIpDatabase;
  readonly ipVersion?: 4 | 6;
}

/**
 * What each path must hold, by the type its file declares: a City database
 * (`GeoLite2-City`, `GeoIP2-City`), a Country database (`GeoLite2-Country`,
 * `GeoIP2-Country`), or an ASN database (`GeoLite2-ASN`). Swapped paths or a
 * wrong database type are refused.
 */
const DATABASE_TYPE: Readonly<
  Record<MaxMindDatabaseKey, { readonly name: RegExp; readonly label: string }>
> = {
  city: { name: /(?:^|-)City(?:-|$)/, label: 'a City database' },
  country: { name: /(?:^|-)Country(?:-|$)/, label: 'a Country database' },
  asn: { name: /(?:^|-)ASN(?:-|$)/, label: 'an ASN database' },
};

function assertDatabasePath(key: MaxMindDatabaseKey, value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`GeoIP ${key} database path must be a non-empty string`);
  }
  return value;
}

/** Validate runtime path shape: exactly one of `city` or `country`, plus optional `asn`. */
function resolveMaxMindPaths(paths: MaxMindGeoIpPaths): ResolvedMaxMindPaths {
  if (!isRecord(paths)) {
    throw new TypeError(
      'GeoIP paths must be an object specifying either city or country',
    );
  }
  const hasCity = paths.city !== undefined;
  const hasCountry = paths.country !== undefined;
  if (hasCity && hasCountry) {
    throw new TypeError('GeoIP paths must specify either city or country, not both');
  }
  if (!hasCity && !hasCountry) {
    throw new TypeError('GeoIP paths must specify either city or country');
  }
  const primary: ResolvedMaxMindPaths['primary'] = hasCity
    ? { key: 'city', path: assertDatabasePath('city', paths.city) }
    : { key: 'country', path: assertDatabasePath('country', paths.country) };
  const asn = paths.asn === undefined ? undefined : assertDatabasePath('asn', paths.asn);
  return asn === undefined ? { primary } : { primary, asn };
}

function isMaxMindPeer(value: unknown): value is StructuralMaxMindPeer {
  return isRecord(value) && typeof value.open === 'function';
}

/** The database one opened file is, refused when its metadata is unreadable or of the wrong type. */
function databaseOf(
  key: MaxMindDatabaseKey,
  path: string,
  reader: StructuralMaxMindReader,
): VerifiedMaxMindDatabase {
  const metadata = MaxMindMetadataSchema.safeParse(reader.metadata);
  if (!metadata.success) {
    throw new GeoIpFileRefusal(`GeoIP ${key} database ${path} has no readable metadata`);
  }
  const { databaseType, buildEpoch, ipVersion } = metadata.data;
  const expected = DATABASE_TYPE[key];
  if (!expected.name.test(databaseType)) {
    throw new GeoIpFileRefusal(
      `GeoIP ${key} database ${path} is ${databaseType}, not ${expected.label}`,
    );
  }
  return {
    database: Object.freeze({ path, type: databaseType, builtAt: buildEpoch.getTime() }),
    ...(ipVersion === undefined ? {} : { ipVersion }),
  };
}

interface StructuralMaxMindPeer {
  open(
    path: string,
    options?: { watchForUpdates?: boolean },
  ): Promise<StructuralMaxMindReader>;
}

// Keep the optional peer outside the shared build graph. A literal external
// dynamic import is rewritten to a createRequire shim under the Node target;
// the shim is then hoisted into a shared chunk imported by browser entries.
const MAXMIND_PEER = 'maxmind';

function closeReadersSettled(
  readers: readonly (StructuralMaxMindReader | undefined)[],
): Promise<PromiseSettledResult<void>[]> {
  return Promise.allSettled(
    readers.map((reader) => Promise.resolve().then(() => reader?.close?.())),
  );
}

/** The files' identity; a file that cannot be read is named in the refusal, path and code. */
async function revisionOfResolved(resolvedPaths: ResolvedMaxMindPaths): Promise<string> {
  const targets: { readonly key: MaxMindDatabaseKey; readonly path: string }[] = [
    resolvedPaths.primary,
  ];
  if (resolvedPaths.asn !== undefined) {
    targets.push({ key: 'asn', path: resolvedPaths.asn });
  }
  const entries = await Promise.all(
    targets.map(async ({ key, path }) => {
      try {
        const resolved = await realpath(path);
        const metadata = await stat(resolved, { bigint: true });
        return [
          key,
          resolved,
          metadata.dev,
          metadata.ino,
          metadata.size,
          metadata.mtimeNs,
        ].join(':');
      } catch (error) {
        const code = errnoOf(error);
        throw new Error(
          `GeoIP database is unavailable: ${path}${code ? ` (${code})` : ''}`,
          {
            cause: error,
          },
        );
      }
    }),
  );
  return entries.join('|');
}

async function revisionOf(paths: MaxMindGeoIpPaths): Promise<string> {
  return revisionOfResolved(resolveMaxMindPaths(paths));
}

/**
 * Lazy optional-peer adapter. It opens either City or Country with an optional ASN database as
 * one stable generation, refuses a file whose declared type does not match its path, and reports
 * each file's build date.
 */
export function createMaxMindGeoIpLoader(
  options: MaxMindGeoIpLoaderOptions = {},
): GeoIpReaderLoader<MaxMindGeoIpPaths> {
  // biome-ignore lint/plugin/no-unapproved-dynamic-import: an optional peer, needed only when a database is opened.
  const loadPeer = options.loadPeer ?? (() => import(MAXMIND_PEER));
  return {
    revision: revisionOf,
    async open(paths, expectedRevision) {
      const resolvedPaths = resolveMaxMindPaths(paths);
      const before = await revisionOfResolved(resolvedPaths);
      if (before !== expectedRevision) {
        throw new Error('GeoIP database changed before opening a generation');
      }
      // Boundary over the optional peer, loaded by name at runtime: the module
      // has no type here, and the one member used is checked structurally next.
      const peer = await loadPeer();
      if (!isMaxMindPeer(peer)) {
        throw new Error('The optional maxmind peer does not expose open()');
      }
      const primaryReader = await peer.open(resolvedPaths.primary.path, {
        watchForUpdates: false,
      });
      let asnReader: StructuralMaxMindReader | undefined;
      try {
        const verifiedPrimary = databaseOf(
          resolvedPaths.primary.key,
          resolvedPaths.primary.path,
          primaryReader,
        );
        const databases: Partial<Record<MaxMindDatabaseKey, GeoIpDatabase>> = {
          [resolvedPaths.primary.key]: verifiedPrimary.database,
        };
        let asnIpVersion: 4 | 6 | undefined;
        if (resolvedPaths.asn !== undefined) {
          asnReader = await peer.open(resolvedPaths.asn, { watchForUpdates: false });
          const verifiedAsn = databaseOf('asn', resolvedPaths.asn, asnReader);
          databases.asn = verifiedAsn.database;
          asnIpVersion = verifiedAsn.ipVersion;
        }
        const after = await revisionOfResolved(resolvedPaths);
        if (after !== before) {
          throw new Error('GeoIP database changed while opening a generation');
        }
        const primaryIpVersion = verifiedPrimary.ipVersion;
        let activePrimary: StructuralMaxMindReader | undefined = primaryReader;
        let activeAsn: StructuralMaxMindReader | undefined = asnReader;
        let closePromise: Promise<void> | undefined;
        return {
          databases: Object.freeze(databases),
          lookup(ip) {
            if (closePromise !== undefined || !activePrimary) {
              throw new Error('GeoIP reader is closed');
            }
            const address = normalizeIpLiteral(ip);
            const isIpv6 = address.includes(':');
            // `mmdb-lib` walks an IPv4-only tree by the first 32 bits of an IPv6 literal,
            // colliding `2000::/3` with public `32.0.0.0/3` IPv4 ranges; skip IPv4-only readers.
            const geoRecord =
              isIpv6 && primaryIpVersion === 4 ? null : activePrimary.get(address);
            const asnRecord =
              isIpv6 && asnIpVersion === 4 ? null : activeAsn?.get(address);
            if (!asnRecord || typeof asnRecord !== 'object') return geoRecord;
            if (!geoRecord || typeof geoRecord !== 'object') return asnRecord;
            return { ...geoRecord, ...asnRecord };
          },
          close() {
            if (closePromise !== undefined) return closePromise;
            const primaryToClose = activePrimary;
            const asnToClose = activeAsn;
            activePrimary = undefined;
            activeAsn = undefined;
            closePromise = closeReadersSettled([primaryToClose, asnToClose]).then(
              (results) => {
                const rejected = results.find(
                  (result): result is PromiseRejectedResult =>
                    result.status === 'rejected',
                );
                if (rejected) throw rejected.reason;
              },
            );
            return closePromise;
          },
        } satisfies GeoIpReader;
      } catch (error) {
        await closeReadersSettled([primaryReader, asnReader]);
        throw error;
      }
    },
  };
}
