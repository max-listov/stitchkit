import { realpath, stat } from 'node:fs/promises';
import { z } from 'zod';
import { errnoOf } from '../internal/errno';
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

/** The two facts of a MaxMind reader's metadata this adapter checks. */
const MaxMindMetadataSchema = z.object({ databaseType: z.string(), buildEpoch: z.date() });

/**
 * What each path must hold, by the type its file declares: a City database
 * (`GeoLite2-City`, `GeoIP2-City`) and an ASN one (`GeoLite2-ASN`). Two swapped
 * paths, or a Country database where the City one belongs, are refused.
 */
const DATABASE_TYPE: Readonly<
  Record<keyof MaxMindGeoIpPaths, { readonly name: RegExp; readonly label: string }>
> = {
  city: { name: /(?:^|-)City(?:-|$)/, label: 'a City database' },
  asn: { name: /(?:^|-)ASN(?:-|$)/, label: 'an ASN database' },
};

/** The database one opened file is, refused when its metadata is unreadable or of the wrong type. */
function databaseOf(
  key: keyof MaxMindGeoIpPaths,
  path: string,
  reader: StructuralMaxMindReader,
): GeoIpDatabase {
  const metadata = MaxMindMetadataSchema.safeParse(reader.metadata);
  if (!metadata.success) {
    throw new GeoIpFileRefusal(`GeoIP ${key} database ${path} has no readable metadata`);
  }
  const { databaseType, buildEpoch } = metadata.data;
  const expected = DATABASE_TYPE[key];
  if (!expected.name.test(databaseType)) {
    throw new GeoIpFileRefusal(
      `GeoIP ${key} database ${path} is ${databaseType}, not ${expected.label}`,
    );
  }
  return Object.freeze({ path, type: databaseType, builtAt: buildEpoch.getTime() });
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

/** The files' identity; a file that cannot be read is named in the refusal, path and code. */
async function revisionOf(paths: MaxMindGeoIpPaths): Promise<string> {
  const entries = await Promise.all(
    [paths.city, paths.asn]
      .filter((path): path is string => path !== undefined)
      .map(async (path) => {
        try {
          const [resolved, metadata] = await Promise.all([realpath(path), stat(path)]);
          return [
            resolved,
            metadata.dev,
            metadata.ino,
            metadata.size,
            Math.trunc(metadata.mtimeMs),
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

/**
 * Lazy optional-peer adapter. It opens City and optional ASN as one stable generation and
 * refuses a file whose declared type does not match its path; it reports each file's build date.
 */
export function createMaxMindGeoIpLoader(
  options: MaxMindGeoIpLoaderOptions = {},
): GeoIpReaderLoader<MaxMindGeoIpPaths> {
  const loadPeer = options.loadPeer ?? (() => import(MAXMIND_PEER));
  return {
    revision: revisionOf,
    async open(paths, expectedRevision) {
      const before = await revisionOf(paths);
      if (before !== expectedRevision) {
        throw new Error('GeoIP database changed before opening a generation');
      }
      // Boundary over the optional peer, loaded by name at runtime: the module
      // has no type here, and the one member used is checked structurally next.
      const peer = (await loadPeer()) as StructuralMaxMindPeer;
      if (!peer || typeof peer.open !== 'function') {
        throw new Error('The optional maxmind peer does not expose open()');
      }
      const city = await peer.open(paths.city, { watchForUpdates: false });
      let asn: StructuralMaxMindReader | undefined;
      try {
        const databases: Partial<Record<keyof MaxMindGeoIpPaths, GeoIpDatabase>> = {
          city: databaseOf('city', paths.city, city),
        };
        if (paths.asn) {
          asn = await peer.open(paths.asn, { watchForUpdates: false });
          databases.asn = databaseOf('asn', paths.asn, asn);
        }
        const after = await revisionOf(paths);
        if (after !== before)
          throw new Error('GeoIP database changed while opening a generation');
        return {
          databases: Object.freeze(databases),
          lookup(ip) {
            const cityRecord = city.get(ip);
            const asnRecord = asn?.get(ip);
            if (!asnRecord || typeof asnRecord !== 'object') return cityRecord;
            if (!cityRecord || typeof cityRecord !== 'object') return asnRecord;
            return { ...cityRecord, ...asnRecord };
          },
          async close() {
            await Promise.all([city.close?.(), asn?.close?.()]);
          },
        } satisfies GeoIpReader;
      } catch (error) {
        await Promise.allSettled([city.close?.(), asn?.close?.()]);
        throw error;
      }
    },
  };
}
