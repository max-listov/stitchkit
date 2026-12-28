/**
 * Offline self-detection of the current machine's country.
 *
 * Strategy:
 * 1. Inspect non-internal public IPv4/IPv6 addresses on local network interfaces (`os.networkInterfaces()`)
 *    against the bundled offline `server-country` MMDB — identifies VPS and public servers even when
 *    their system timezone is `Etc/UTC`.
 * 2. When no public interface IP matches (laptops and NAT hosts), resolve the system IANA timezone
 *    through `/usr/share/zoneinfo/zone.tab` (with single-country fallback to `zone1970.tab`) — avoids
 *    decompressing the IP database completely on NAT hosts and refreshes automatically when the
 *    timezone changes or the cache TTL expires.
 * 3. Return `{ country: null, source: null }` honestly when neither signal yields a country.
 */
import { readFileSync } from 'node:fs';
import { networkInterfaces as osNetworkInterfaces } from 'node:os';
import { assertTimerMs } from '../internal/deadline';
import { isPublicIp, normalizeIpLiteral } from '../internal/request';
import { type MachineCountry, normalizeCountryCode } from './identity';
import {
  lookupPublicIpsCountry,
  type ServerCountryDatabaseOptions,
} from './server-country';

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_ZONE_TAB_PATHS = [
  '/usr/share/zoneinfo/zone.tab',
  '/usr/share/zoneinfo/zone1970.tab',
] as const;

const UNKNOWN_COUNTRY: MachineCountry = Object.freeze({
  country: null,
  source: null,
});

/** Minimal shape of one network interface entry needed for public-IP extraction. */
export interface MachineNetworkAddress {
  readonly address: string;
  readonly internal?: boolean;
}

/** Map of interface names to their assigned addresses, matching `os.networkInterfaces()`. */
export type MachineNetworkInterfaces = Readonly<
  Record<string, readonly MachineNetworkAddress[] | undefined>
>;

/** Options for {@link detectMachineCountry} and {@link createMachineCountryDetector}. */
export interface DetectMachineCountryOptions extends ServerCountryDatabaseOptions {
  /** Cache lifetime in milliseconds (default `300_000`; `0` disables caching). */
  readonly cacheTtlMs?: number;
  /** Override local network interface enumeration (default `os.networkInterfaces`). */
  readonly networkInterfaces?: () => MachineNetworkInterfaces;
  /** Override current IANA timezone reader (default `Intl.DateTimeFormat().resolvedOptions().timeZone`). */
  readonly timeZone?: () => string | undefined;
  /** Override `zone.tab` content reader (default reads `/usr/share/zoneinfo/zone.tab`). */
  readonly zoneTab?: () => string;
  /** Override wall clock in epoch milliseconds for cache TTL checks (default `Date.now`). */
  readonly clock?: () => number;
}

/** Reusable offline detector with bounded TTL caching and explicit cache invalidation. */
export interface MachineCountryDetector {
  detect(): Promise<MachineCountry>;
  clear(): void;
}

function readDefaultZoneTab(): string {
  let lastError: unknown;
  for (const path of DEFAULT_ZONE_TAB_PATHS) {
    try {
      return readFileSync(path, 'utf8');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('System zone.tab file is unavailable');
}

function defaultTimeZone(): string | undefined {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Parse a `zone.tab` (or `zone1970.tab`) file into a `zoneName -> ISO2` map.
 * Rows with multiple comma-separated country codes are skipped so ambiguous zones never guess.
 */
function parseZoneTab(content: string): ReadonlyMap<string, string> {
  const zones = new Map<string, string>();
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const columns = line.split('\t');
    const rawCountry = columns[0]?.trim() ?? '';
    const zone = columns[2]?.trim() ?? '';
    if (!zone || rawCountry.includes(',')) continue;
    const country = normalizeCountryCode(rawCountry);
    if (country !== null && !zones.has(zone)) {
      zones.set(zone, country);
    }
  }
  return zones;
}

/** Extract deterministic public IPs (IPv4 first, then IPv6) from local non-internal interfaces. */
function collectPublicInterfaceIps(interfaces: MachineNetworkInterfaces): string[] {
  const ipv4: string[] = [];
  const ipv6: string[] = [];
  const seen = new Set<string>();
  for (const name of Object.keys(interfaces).sort()) {
    const entries = interfaces[name];
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      const normalized = normalizeIpLiteral(entry.address);
      if (!isPublicIp(normalized) || seen.has(normalized)) continue;
      seen.add(normalized);
      if (normalized.includes(':')) ipv6.push(normalized);
      else ipv4.push(normalized);
    }
  }
  return [...ipv4, ...ipv6];
}

/**
 * Create a reusable offline machine country detector with TTL caching and immediate refresh on
 * timezone changes.
 */
export function createMachineCountryDetector(
  options: DetectMachineCountryOptions = {},
): MachineCountryDetector {
  assertTimerMs('createMachineCountryDetector cacheTtlMs', options.cacheTtlMs, {
    min: 0,
  });
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const readInterfaces = options.networkInterfaces ?? osNetworkInterfaces;
  const readTimeZone = options.timeZone ?? defaultTimeZone;
  const readZoneTab = options.zoneTab ?? readDefaultZoneTab;
  const clock = options.clock ?? Date.now;

  let zoneMap: ReadonlyMap<string, string> | undefined;
  let cached:
    | {
        readonly at: number;
        readonly timeZone: string | undefined;
        readonly result: MachineCountry;
      }
    | undefined;
  let inflight: Promise<MachineCountry> | undefined;

  const lookupTimeZoneCountry = (timeZone: string | undefined): string | null => {
    const trimmed = timeZone?.trim();
    if (!trimmed) return null;
    if (!zoneMap) {
      try {
        zoneMap = parseZoneTab(readZoneTab());
      } catch (error) {
        options.onError?.(error);
        return null;
      }
    }
    return zoneMap.get(trimmed) ?? null;
  };

  const safeReadTimeZone = (): string | undefined => {
    try {
      return readTimeZone();
    } catch (error) {
      options.onError?.(error);
      return undefined;
    }
  };

  const evaluate = async (): Promise<MachineCountry> => {
    const currentZone = safeReadTimeZone();
    let publicIps: string[] = [];
    try {
      publicIps = collectPublicInterfaceIps(readInterfaces());
    } catch (error) {
      options.onError?.(error);
    }

    if (publicIps.length > 0) {
      const fromIp = await lookupPublicIpsCountry(publicIps, options);
      if (fromIp !== null) {
        return Object.freeze({ country: fromIp, source: 'ip-database' });
      }
    }

    const fromZone = lookupTimeZoneCountry(currentZone);
    if (fromZone !== null) {
      return Object.freeze({ country: fromZone, source: 'time-zone' });
    }
    return UNKNOWN_COUNTRY;
  };

  const detect = async (): Promise<MachineCountry> => {
    const now = clock();
    const currentZone = safeReadTimeZone();
    if (cacheTtlMs > 0 && cached && now - cached.at < cacheTtlMs) {
      const timezoneMoved =
        cached.result.source !== 'ip-database' && cached.timeZone !== currentZone;
      if (!timezoneMoved) return cached.result;
    }
    if (inflight) return inflight;
    const run = evaluate()
      .then((result) => {
        if (cacheTtlMs > 0) {
          cached = { at: clock(), timeZone: currentZone, result };
        }
        return result;
      })
      .finally(() => {
        if (inflight === run) inflight = undefined;
      });
    inflight = run;
    return run;
  };

  return {
    detect,
    clear() {
      cached = undefined;
      zoneMap = undefined;
    },
  };
}

let defaultDetector: MachineCountryDetector | undefined;

function hasCustomOptions(options: DetectMachineCountryOptions | undefined): boolean {
  if (!options) return false;
  return (
    options.cacheTtlMs !== undefined ||
    options.database !== undefined ||
    options.databasePath !== undefined ||
    options.networkInterfaces !== undefined ||
    options.timeZone !== undefined ||
    options.zoneTab !== undefined ||
    options.clock !== undefined ||
    options.onError !== undefined
  );
}

/**
 * Detect the current machine's country offline: public local NIC IP via bundled `server-country`
 * MMDB first, then system timezone via `zone.tab`, or `{ country: null, source: null }`.
 */
export async function detectMachineCountry(
  options?: DetectMachineCountryOptions,
): Promise<MachineCountry> {
  assertTimerMs('detectMachineCountry cacheTtlMs', options?.cacheTtlMs, { min: 0 });
  if (hasCustomOptions(options)) {
    return createMachineCountryDetector(options).detect();
  }
  defaultDetector ??= createMachineCountryDetector();
  return defaultDetector.detect();
}
