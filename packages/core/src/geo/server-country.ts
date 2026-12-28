/**
 * Offline IP and host country lookup backed by StitchKit's bundled PDDL `server-country` database.
 *
 * Loads the gzip-compressed MMDB lazily on first public-IP lookup — from `Bun.embeddedFiles`
 * inside a compiled `buildBunProgram` executable, or from the package's `geo-data/` directory in
 * a checkout or `node_modules`.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { embeddedFile } from '../internal/bun-command';
import { assertTimerMs, withDeadline } from '../internal/deadline';
import { isPublicIp, normalizeIpLiteral } from '../internal/request';
import { type MmdbCountryReader, openMmdbCountryReader } from './mmdb';

/**
 * Embedded file key used when bundling the offline server-country database into a compiled
 * `buildBunProgram({ files: { [SERVER_COUNTRY_EMBEDDED_FILE]: serverCountryDatabasePath() } })`.
 */
export const SERVER_COUNTRY_EMBEDDED_FILE = 'stitchkit/geo/server-country.mmdb.gz';

const DEFAULT_RESOLVE_TIMEOUT_MS = 5_000;
const HOSTNAME_RE = /^[a-zA-Z0-9.-]+$/;

/** Database source overrides shared by `lookupServerCountry` and `detectMachineCountry`. */
export interface ServerCountryDatabaseOptions {
  /** Custom raw or gzip-compressed MMDB bytes (or loader thunk), replacing the bundled database. */
  readonly database?: Uint8Array | (() => Uint8Array | Promise<Uint8Array>);
  /** Path to a custom `.mmdb` or `.mmdb.gz` file on disk, replacing the bundled database. */
  readonly databasePath?: string;
  /** Diagnostic hook called when reading the database or resolving a host fails. */
  readonly onError?: (error: unknown) => void;
}

/** Options for {@link lookupServerCountry}. */
export interface LookupServerCountryOptions extends ServerCountryDatabaseOptions {
  /** Override DNS hostname resolution (for tests or custom resolvers). */
  readonly resolveHost?: (host: string) => Promise<string | readonly string[] | null>;
  /** Maximum time in milliseconds to wait for hostname DNS lookup (default `5_000`). */
  readonly resolveTimeoutMs?: number;
}

function packageGeoDataCandidates(relativePath: string): string[] {
  const moduleUrl: string = import.meta.url;
  if (!moduleUrl.startsWith('file:')) return [];
  const candidates: string[] = [];
  for (const prefix of ['../../', '../']) {
    try {
      candidates.push(fileURLToPath(new URL(`${prefix}${relativePath}`, moduleUrl)));
    } catch {
      // Ignore unresolvable relative URLs in unusual bundler environments.
    }
  }
  return candidates;
}

/**
 * Locate the bundled `server-country.mmdb.gz` file shipped with `stitchkit` on disk, or
 * `undefined` when running from a single-file compiled executable without package files on disk.
 */
export function serverCountryDatabasePath(): string | undefined {
  for (const candidate of packageGeoDataCandidates('geo-data/server-country.mmdb.gz')) {
    const info = statSync(candidate, { throwIfNoEntry: false });
    if (info?.isFile() && info.size > 0) return candidate;
  }
  return undefined;
}

let cachedDefaultReader: MmdbCountryReader | undefined;
let inflightDefaultReader: Promise<MmdbCountryReader> | undefined;

async function readDefaultDatabaseBytes(): Promise<Uint8Array> {
  const embedded = embeddedFile(SERVER_COUNTRY_EMBEDDED_FILE);
  if (embedded) {
    return new Uint8Array(await embedded.arrayBuffer());
  }
  const diskPath = serverCountryDatabasePath();
  if (!diskPath) {
    throw new Error(
      `Bundled offline server-country database is unavailable: embed ${SERVER_COUNTRY_EMBEDDED_FILE} via buildBunProgram files or pass databasePath`,
    );
  }
  return new Uint8Array(readFileSync(diskPath));
}

/** Load and cache the default bundled MMDB reader, or open a caller-provided database source. */
export async function loadServerCountryReader(
  options: ServerCountryDatabaseOptions = {},
): Promise<MmdbCountryReader> {
  if (options.database !== undefined) {
    const bytes =
      typeof options.database === 'function'
        ? await options.database()
        : options.database;
    return openMmdbCountryReader(bytes);
  }
  if (options.databasePath !== undefined) {
    return openMmdbCountryReader(new Uint8Array(readFileSync(options.databasePath)));
  }
  if (cachedDefaultReader) return cachedDefaultReader;
  if (!inflightDefaultReader) {
    inflightDefaultReader = readDefaultDatabaseBytes()
      .then((bytes) => {
        const reader = openMmdbCountryReader(bytes);
        cachedDefaultReader = reader;
        return reader;
      })
      .finally(() => {
        inflightDefaultReader = undefined;
      });
  }
  return inflightDefaultReader;
}

function unwrapHostLiteral(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isPlausibleHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  if (!HOSTNAME_RE.test(host)) return false;
  if (host.startsWith('.') || host.endsWith('..')) return false;
  return true;
}

async function defaultResolveHost(host: string): Promise<readonly string[]> {
  const records = await dnsLookup(host, { all: true, verbatim: true });
  return records.map((entry) => entry.address);
}

/**
 * Look up the ISO 3166-1 alpha-2 country code for one or more already-extracted public IP
 * addresses, skipping database loading completely when the list contains no public IP.
 */
export async function lookupPublicIpsCountry(
  addresses: readonly string[],
  options: ServerCountryDatabaseOptions = {},
): Promise<string | null> {
  const publicIps: string[] = [];
  for (const raw of addresses) {
    const normalized = normalizeIpLiteral(raw);
    if (isPublicIp(normalized)) publicIps.push(normalized);
  }
  if (publicIps.length === 0) return null;
  let reader: MmdbCountryReader;
  try {
    reader = await loadServerCountryReader(options);
  } catch (error) {
    options.onError?.(error);
    return null;
  }
  for (const ip of publicIps) {
    const country = reader.lookupCountry(ip);
    if (country !== null) return country;
  }
  return null;
}

/**
 * Resolve the physical server country (ISO 3166-1 alpha-2, e.g. `'DE'`, `'US'`) for a public IP
 * address or hostname using the bundled offline PDDL `server-country` database.
 *
 * Private, loopback, link-local, CGNAT, ULA, malformed, and unresolvable inputs return `null`.
 */
export async function lookupServerCountry(
  ipOrHost: string,
  options: LookupServerCountryOptions = {},
): Promise<string | null> {
  assertTimerMs('lookupServerCountry resolveTimeoutMs', options.resolveTimeoutMs);
  const timeoutMs = options.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
  const candidate = unwrapHostLiteral(ipOrHost);
  if (!candidate) return null;

  const normalized = normalizeIpLiteral(candidate);
  if (isIP(normalized) !== 0) {
    return lookupPublicIpsCountry([normalized], options);
  }

  if (!isPlausibleHostname(candidate)) return null;

  const resolveHost = options.resolveHost ?? defaultResolveHost;
  let resolved: string | readonly string[] | null;
  try {
    const outcome = await withDeadline(resolveHost(candidate), timeoutMs);
    if (!outcome.settled) {
      options.onError?.(
        new Error(`Hostname DNS lookup for ${candidate} timed out after ${timeoutMs} ms`),
      );
      return null;
    }
    resolved = outcome.value;
  } catch (error) {
    options.onError?.(error);
    return null;
  }

  if (resolved === null) return null;
  const addresses = typeof resolved === 'string' ? [resolved] : resolved;
  return lookupPublicIpsCountry(addresses, options);
}
